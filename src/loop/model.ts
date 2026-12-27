export type ToolCallRequest = {
  name: string;
  arguments: Record<string, unknown>;
};

export type ModelMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | { role: "assistant"; content: string }
  | { role: "tool"; name: string; content: string; isError?: boolean };

export type ModelDecision = {
  toolCall: ToolCallRequest;
  /** Every call, when the model made more than one. Replaces `toolCall`. */
  toolCalls?: ToolCallRequest[];
  usage: { promptTokens: number; completionTokens: number };
};

export type ModelClient = {
  /** Ask the model for its next tool call. Throwing fails the turn, not the session. */
  decide(args: {
    instructions: string;
    tools: Array<{ name: string; description: string; inputSchema: unknown }>;
    messages: ModelMessage[];
  }): Promise<ModelDecision>;
};

/** One entry per model decision. A list plays several actions in one turn, up to `maxActions`. */
export type ScriptEntry = ToolCallRequest | ToolCallRequest[];

/**
 * Scripted model for tests: returns predetermined tool calls in order.
 * When the queue is exhausted, always returns wait.
 */
export function createScriptedModel(script: ScriptEntry[]): ModelClient {
  let index = 0;
  return {
    async decide() {
      const entry = script[index];
      index += 1;
      const calls = Array.isArray(entry) ? entry : entry ? [entry] : [];
      return {
        toolCall: calls[0] ?? { name: "wait", arguments: {} },
        ...(calls.length > 1 ? { toolCalls: calls } : {}),
        usage: { promptTokens: 1, completionTokens: 1 },
      };
    },
  };
}
