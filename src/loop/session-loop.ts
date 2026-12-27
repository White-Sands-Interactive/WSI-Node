import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { Logger } from "../logger.js";
import { log } from "../logger.js";
import type { AgentEvent } from "../types.js";
import type { AttemptRecord, SessionEventName, StepRecord, TokenUsage, ToolDescriptor, TurnReport } from "../protocol.js";
import { SDK_VERSION } from "../protocol.js";
import type { ModelClient, ModelMessage, ToolCallRequest } from "./model.js";
import { isSubgoalTool, SUBGOAL_INSTRUCTIONS, SubgoalBoard } from "./subgoals.js";

export type LoopEvent = {
  event: SessionEventName;
  action?: string;
  args?: Record<string, unknown>;
  error?: string;
};

export function loopEventToAgentEvent(sessionId: string, event: LoopEvent): AgentEvent {
  if (event.event === "action") {
    return {
      type: "action",
      sessionId,
      action: event.action ?? "unknown",
      args: event.args ?? {},
    };
  }
  if (event.event === "retry") {
    return {
      type: "retry",
      sessionId,
      action: event.action ?? "unknown",
      args: event.args ?? {},
      error: event.error ?? "action failed",
    };
  }
  if (event.event === "subgoal") {
    return {
      type: "subgoal",
      sessionId,
      action: event.action ?? "unknown",
      args: event.args ?? {},
      ...(event.error ? { error: event.error } : {}),
    };
  }
  return {
    type: "turnFailed",
    sessionId,
    error: event.error ?? "turn failed",
    ...(event.action ? { action: event.action } : {}),
    ...(event.args ? { args: event.args } : {}),
  };
}

export type SessionLoopOptions = {
  sessionId: string;
  transport: Transport;
  instructions: string;
  goal?: string;
  /** How many actions one turn may play. Default 1. */
  maxActions?: number;
  /** false takes the subgoal tools away. */
  subgoals?: boolean;
  model: ModelClient;
  logger?: Logger;
  onUsage: (tokens: number) => void | Promise<void>;
  onTurnResult: (result: TurnReport) => void;
  onEvent?: (event: LoopEvent) => void;
};

/**
 * Request timeout for the blocking `wait` tool. The MCP SDK always arms a
 * timer, and Node clamps delays above 2^31-1 ms (or Infinity) to 1 ms, so the
 * largest valid delay (~24.8 days) is how we say "no timeout".
 */
const WAIT_REQUEST_TIMEOUT_MS = 2 ** 31 - 1;

type ToolPayload = { isError: boolean; text: string; json: unknown };

function parseToolPayload(result: {
  isError?: boolean;
  content: Array<{ type: string; text?: string }>;
}): ToolPayload {
  const text = result.content
    .filter((entry) => entry.type === "text" && typeof entry.text === "string")
    .map((entry) => entry.text!)
    .join("\n");
  let json: unknown = text;
  try {
    json = JSON.parse(text);
  } catch {
    // keep text
  }
  return { isError: Boolean(result.isError), text, json };
}

function toolErrorMessage(result: ToolPayload): string {
  if (typeof result.json === "object" && result.json && "error" in result.json) {
    return String((result.json as { error: unknown }).error);
  }
  return result.text;
}

function isStateTool(name: string): boolean {
  return name === "wait" || name === "see";
}

/** The model could not answer. This turn fails and the next one asks it again. */
class ModelRequestError extends Error {}

type Played = { error?: string; result?: ToolPayload };

/**
 * Per-session MCP client loop:
 * wait → read view → ask model → play its actions → retry once on error → report turn.
 * Subgoal calls are applied here and are not a move.
 */
export class SessionLoop {
  private readonly options: SessionLoopOptions;
  private client: Client | null = null;
  private readonly board = new SubgoalBoard();
  private stopped = false;
  private runPromise: Promise<void> | null = null;

  constructor(options: SessionLoopOptions) {
    this.options = options;
  }

  async start(): Promise<void> {
    if (this.runPromise) return;
    const client = new Client({ name: "agent-player", version: SDK_VERSION });
    await client.connect(this.options.transport);
    this.client = client;
    this.runPromise = this.run().catch((error) => {
      if (this.stopped) return;
      const message = error instanceof Error ? error.message : String(error);
      log(this.options.logger, "error", `session ${this.options.sessionId} crashed: ${message}`);
      this.options.onTurnResult({ ok: false, error: message, attempts: 0 });
    });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    try {
      await this.client?.close();
    } catch {
      // ignore
    }
    this.client = null;
    await this.runPromise?.catch(() => undefined);
    this.runPromise = null;
  }

  private async callTool(name: string, args: Record<string, unknown>): Promise<ToolPayload> {
    if (!this.client) throw new Error("Client not connected");
    // wait blocks until the game calls turn(), which can be any time later,
    // so it must not get the MCP SDK's 60 s request timeout. Action tools keep it.
    const options = name === "wait" ? { timeout: WAIT_REQUEST_TIMEOUT_MS } : undefined;
    const result = await this.client.callTool({ name, arguments: args }, undefined, options);
    return parseToolPayload(result as {
      isError?: boolean;
      content: Array<{ type: string; text?: string }>;
    });
  }

  private get subgoalsOn(): boolean {
    return this.options.subgoals !== false;
  }

  private get maxActions(): number {
    return this.options.maxActions ?? 1;
  }

  private instructions(): string {
    const { instructions, goal } = this.options;
    return [
      instructions,
      goal ? `Your goal: ${goal}` : "",
      this.subgoalsOn ? SUBGOAL_INSTRUCTIONS : "",
      this.maxActions > 1
        ? `You may call up to ${this.maxActions} action tools in one reply. They run in the order you call them, so you can speak and then act.`
        : "",
    ].filter((part) => part.length > 0).join("\n\n");
  }

  private async decide(actionTools: ToolDescriptor[], messages: ModelMessage[], usage: TokenUsage): Promise<ToolCallRequest[]> {
    const decision = await this.options.model
      .decide({
        instructions: this.instructions(),
        tools: this.subgoalsOn ? [...actionTools, ...this.board.tools()] : actionTools,
        messages,
      })
      .catch((error: unknown) => {
        throw new ModelRequestError(`model request failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    usage.promptTokens += decision.usage.promptTokens;
    usage.completionTokens += decision.usage.completionTokens;
    await this.options.onUsage(decision.usage.promptTokens + decision.usage.completionTokens);
    return decision.toolCalls?.length ? decision.toolCalls : [decision.toolCall];
  }

  private emit(event: LoopEvent): void {
    this.options.onEvent?.(event);
  }

  private async run(): Promise<void> {
    if (!this.client) return;

    const listed = await this.client.listTools();
    const actionTools = listed.tools
      .filter((tool) => !isStateTool(tool.name) && !(this.subgoalsOn && isSubgoalTool(tool.name)))
      .map((tool) => ({
        name: tool.name,
        description: tool.description ?? tool.name,
        inputSchema: tool.inputSchema as ToolDescriptor["inputSchema"],
      }));

    while (!this.stopped) {
      const view = await this.callTool("wait", {});
      if (this.stopped) break;
      if (view.isError) {
        this.options.onTurnResult({ ok: false, error: view.text, attempts: 0 });
        continue;
      }
      const usage: TokenUsage = { promptTokens: 0, completionTokens: 0 };
      const attempts: AttemptRecord[] = [];
      try {
        this.options.onTurnResult(await this.playTurn(actionTools, view.text, usage, attempts));
      } catch (error) {
        if (!(error instanceof ModelRequestError)) throw error;
        log(this.options.logger, "warn", `session ${this.options.sessionId}: ${error.message}`);
        this.options.onTurnResult({
          ok: false,
          error: error.message,
          attempts: attempts.length,
          ...(attempts.length > 0 ? { attemptDetails: attempts } : {}),
          usage,
        });
      }
    }
  }

  /** One turn: subgoal calls are free, and the first action gets one retry. */
  private async playTurn(
    actionTools: ToolDescriptor[],
    view: string,
    usage: TokenUsage,
    attempts: AttemptRecord[],
  ): Promise<TurnReport> {
    this.board.beginTurn();
    const messages: ModelMessage[] = [{ role: "user", content: this.turnPrompt(view) }];

    for (;;) {
      const calls = await this.decide(actionTools, messages, usage);
      const moves: ToolCallRequest[] = [];
      for (const call of calls) {
        if (this.subgoalsOn && isSubgoalTool(call.name) && this.board.open) messages.push(...this.useSubgoal(call));
        else moves.push(call);
      }
      const [first, ...rest] = moves.slice(0, this.maxActions);
      if (!first) continue;

      const played = await this.play(first);
      if (played.error === undefined) {
        const steps: StepRecord[] = [{ action: first.name, args: first.arguments, result: played.result?.json }];
        // A later action that fails ends the turn. The ones before it stand.
        for (const call of rest) {
          const next = await this.play(call);
          steps.push({
            action: call.name,
            args: call.arguments,
            ...(next.result ? { result: next.result.json } : {}),
            ...(next.error === undefined ? {} : { error: next.error }),
          });
          if (next.error !== undefined) break;
        }
        return {
          ok: true,
          action: first.name,
          args: first.arguments,
          result: played.result?.json,
          attempts: attempts.length + 1,
          usage,
          ...(steps.length > 1 ? { steps } : {}),
        };
      }

      const previous = attempts[0];
      if (previous && !this.isMove(first.name)) {
        const error = `Retry returned ${first.name} instead of an action (after: ${previous.error})`;
        this.emit({ event: "turnFailed", error });
        return { ok: false, error, attempts: 1, attemptDetails: attempts, usage };
      }
      attempts.push({ action: first.name, args: first.arguments, error: played.error });
      const event = { action: first.name, args: first.arguments, error: played.error };
      if (previous) {
        log(this.options.logger, "warn", `session ${this.options.sessionId} retry ${first.name} failed: ${played.error}`);
        this.emit({ event: "turnFailed", ...event });
        return { ok: false, error: played.error, attempts: 2, attemptDetails: attempts, usage };
      }
      log(this.options.logger, "warn", `session ${this.options.sessionId} action ${first.name} failed: ${played.error}; retrying once`);
      this.emit({ event: "retry", ...event });
      messages.push(...retryMessages(first, played.result?.text || played.error, played.error, view));
    }
  }

  private turnPrompt(view: string): string {
    if (!this.subgoalsOn) return `It is your turn. Current view:\n${view}\nCall exactly one action tool.`;
    return [
      "It is your turn. Current view:",
      view,
      "",
      this.board.listText(),
      "",
      "You may call add_subgoal, update_subgoal, or complete_subgoal. Those are not a move.",
      "Otherwise call exactly one action tool.",
    ].join("\n");
  }

  /** wait and see are how the loop reads state, and subgoal calls are bookkeeping. Neither is a move. */
  private isMove(name: string): boolean {
    return !isStateTool(name) && !(this.subgoalsOn && isSubgoalTool(name));
  }

  private async play(call: ToolCallRequest): Promise<Played> {
    if (isStateTool(call.name)) return { error: `${call.name} is not an action` };
    if (!this.isMove(call.name)) return { error: "subgoal tools are closed for this turn" };
    this.emit({ event: "action", action: call.name, args: call.arguments });
    const result = await this.callTool(call.name, call.arguments);
    return result.isError ? { error: toolErrorMessage(result), result } : { result };
  }

  private useSubgoal(call: ToolCallRequest): ModelMessage[] {
    const outcome = this.board.apply(call.name, call.arguments);
    this.emit({
      event: "subgoal",
      action: call.name,
      args: { ...call.arguments, ...(outcome.id ? { id: outcome.id } : {}) },
      ...(outcome.error ? { error: outcome.error } : {}),
    });
    const messages: ModelMessage[] = [
      { role: "assistant", content: `Called ${call.name}(${JSON.stringify(call.arguments)})` },
      {
        role: "tool",
        name: call.name,
        content: `${outcome.text}\n\n${this.board.listText()}`,
        ...(outcome.error ? { isError: true } : {}),
      },
    ];
    if (!this.board.open) {
      messages.push({
        role: "user",
        content: "Subgoal tools are closed for this turn. Call exactly one game action. Do not call wait or see.",
      });
    }
    return messages;
  }
}

function retryMessages(call: ToolCallRequest, result: string, error: string, view: string): ModelMessage[] {
  return [
    { role: "assistant", content: `Called ${call.name}(${JSON.stringify(call.arguments)})` },
    { role: "tool", name: call.name, content: result, isError: true },
    {
      role: "user",
      content: [
        `Action ${call.name} failed: ${error}`,
        "Retry once with a different legal action (or different arguments).",
        "Do not repeat the same failing call. Do not call wait or see.",
        `Current view was:\n${view}`,
      ].join("\n"),
    },
  ];
}
