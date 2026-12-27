import type { ToolDescriptor } from "../protocol.js";

/** The offline copy of the platform's subgoal tools. Limits and texts match the hosted loop. */
const MAX_ACTIVE = 8;
const MAX_CHARACTERS = 240;
const MAX_NOTES = 5;
const MAX_CALLS_PER_TURN = 4;

export const SUBGOAL_INSTRUCTIONS =
  "Subgoals last until you complete them, and only while this session is alive. The session goal stays for the whole session. Call add_subgoal to add one, update_subgoal to record progress, and complete_subgoal to retire it. Those calls are not a game move. After them, call exactly one game action.";

const SUBGOAL_TOOLS: ToolDescriptor[] = [
  {
    name: "add_subgoal",
    description: "Add a subgoal for this session. It stays until you complete it. This is not a game move.",
    inputSchema: {
      type: "object",
      properties: { objective: { type: "string", description: "What this subgoal is, in one sentence." } },
      required: ["objective"],
      additionalProperties: false,
    },
  },
  {
    name: "update_subgoal",
    description: "Record progress on an active subgoal. This is not a game move.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        progress: { type: "string", description: "What has happened toward this subgoal." },
      },
      required: ["id", "progress"],
      additionalProperties: false,
    },
  },
  {
    name: "complete_subgoal",
    description: "Complete an active subgoal and drop it. This is not a game move.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
      additionalProperties: false,
    },
  },
];

export function isSubgoalTool(name: string): boolean {
  return SUBGOAL_TOOLS.some((tool) => tool.name === name);
}

export type SubgoalOutcome = { text: string; id?: string; error?: string };

type Item = { id: string; objective: string; notes: string[] };

/** One session's active subgoals. Completing one removes it. */
export class SubgoalBoard {
  private items: Item[] = [];
  private next = 0;
  private calls = 0;

  beginTurn(): void {
    this.calls = 0;
  }

  get open(): boolean {
    return this.calls < MAX_CALLS_PER_TURN;
  }

  /** The subgoal tools, with the active ids listed so a model can only pick a real one. */
  tools(): ToolDescriptor[] {
    if (!this.open) return [];
    if (this.items.length === 0) return SUBGOAL_TOOLS;
    const ids = this.items.map((item) => item.id);
    return SUBGOAL_TOOLS.map((tool) =>
      tool.inputSchema.properties?.id
        ? {
            ...tool,
            inputSchema: {
              ...tool.inputSchema,
              properties: { ...tool.inputSchema.properties, id: { type: "string", enum: ids } },
            },
          }
        : tool,
    );
  }

  listText(): string {
    if (this.items.length === 0) return "Active subgoals: none.";
    return [
      "Active subgoals:",
      ...this.items.flatMap((item) => [
        `${item.id}. ${item.objective}`,
        `   progress: ${item.notes.length > 0 ? item.notes.join("; ") : "none"}`,
      ]),
    ].join("\n");
  }

  /** A refused call still counts toward the per-turn cap. */
  apply(name: string, args: Record<string, unknown>): SubgoalOutcome {
    if (!this.open) return fail("subgoal tools are closed for this turn");
    this.calls += 1;
    if (name === "add_subgoal") return this.add(argText(args.objective));
    const id = argText(args.id);
    if (!id) return fail("id is required");
    return name === "update_subgoal" ? this.update(id, argText(args.progress)) : this.complete(id);
  }

  private add(objective: string): SubgoalOutcome {
    if (!objective) return fail("objective is required");
    if ([...objective].length > MAX_CHARACTERS) return fail(`objective must be ${MAX_CHARACTERS} characters or less`);
    if (this.items.length >= MAX_ACTIVE) {
      return fail(`${MAX_ACTIVE} active subgoals is the maximum. Complete one before adding another.`);
    }
    this.next += 1;
    const id = String(this.next);
    this.items.push({ id, objective, notes: [] });
    return { text: `Added subgoal ${id}: ${objective}.`, id };
  }

  private update(id: string, progress: string): SubgoalOutcome {
    if (!progress) return fail("progress is required");
    if ([...progress].length > MAX_CHARACTERS) return fail(`progress must be ${MAX_CHARACTERS} characters or less`);
    const item = this.items.find((candidate) => candidate.id === id);
    if (!item) return fail(`no active subgoal with id ${id}`, id);
    item.notes = [...item.notes, progress].slice(-MAX_NOTES);
    return { text: `Updated subgoal ${id}.`, id };
  }

  private complete(id: string): SubgoalOutcome {
    const item = this.items.find((candidate) => candidate.id === id);
    if (!item) return fail(`no active subgoal with id ${id}`, id);
    this.items = this.items.filter((candidate) => candidate !== item);
    return { text: `Completed subgoal ${id} (${item.objective}). It is no longer active.`, id };
  }
}

function fail(error: string, id?: string): SubgoalOutcome {
  return { text: error, error, ...(id ? { id } : {}) };
}

/** Models sometimes send an id as a number. */
function argText(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return String(value);
  return "";
}
