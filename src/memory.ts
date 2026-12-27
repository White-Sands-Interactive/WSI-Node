import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import Database from "better-sqlite3";

/** Actions kept in full. Older ones are folded into one summary entry. */
const MAX_DONE = 50;

export type DoneAction = {
  action: string;
  args: Record<string, unknown>;
  ok: boolean;
  error?: string;
};

/** How often each older action was called, and the newest error among them. */
export type DoneSummary = {
  summary: Record<string, number>;
  lastError?: string;
};

export type DoneEntry = DoneAction | DoneSummary;

type SummaryRow = { counts: string; last_error: string | null };

type ActionRow = {
  action: string;
  args: string;
  ok: number;
  error: string | null;
};

/**
 * SQLite log of actions one game process has already called.
 * Each session reads only its own rows, so a new run starts with an empty list.
 */
export class SessionMemory {
  private readonly db: Database.Database;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path, { timeout: 5000 });
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS actions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        character TEXT NOT NULL,
        action TEXT NOT NULL,
        args TEXT NOT NULL,
        ok INTEGER NOT NULL,
        error TEXT
      );
      CREATE INDEX IF NOT EXISTS actions_by_session ON actions(session_id, id);
      CREATE TABLE IF NOT EXISTS summaries (
        session_id TEXT PRIMARY KEY,
        character TEXT NOT NULL,
        counts TEXT NOT NULL,
        last_error TEXT
      );
    `);
  }

  record(sessionId: string, character: string, entry: DoneAction): void {
    this.db.transaction(() => {
      this.insert(sessionId, character, entry);
      this.fold(sessionId, character);
    })();
  }

  private insert(sessionId: string, character: string, entry: DoneAction): void {
    this.db
      .prepare(
        `INSERT INTO actions (session_id, character, action, args, ok, error)
         VALUES (@sessionId, @character, @action, @args, @ok, @error)`,
      )
      .run({
        sessionId,
        character,
        action: entry.action,
        args: JSON.stringify(entry.args),
        ok: entry.ok ? 1 : 0,
        error: entry.error ?? null,
      });
  }

  /** Move rows past the newest 50 into the session's summary. */
  private fold(sessionId: string, character: string): void {
    const old = this.db
      .prepare("SELECT id, action, error FROM actions WHERE session_id = ? ORDER BY id DESC LIMIT -1 OFFSET ?")
      .all(sessionId, MAX_DONE) as Array<{ id: number; action: string; error: string | null }>;
    const newest = old[0];
    if (!newest) return;
    const before = this.summary(sessionId);
    const counts = new Map(Object.entries(before?.summary ?? {}));
    for (const row of old) counts.set(row.action, (counts.get(row.action) ?? 0) + 1);
    const lastError = old.find((row) => row.error)?.error ?? before?.lastError ?? null;
    this.db
      .prepare(
        `INSERT INTO summaries (session_id, character, counts, last_error) VALUES (?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET counts = excluded.counts, last_error = excluded.last_error`,
      )
      .run(sessionId, character, JSON.stringify(Object.fromEntries(counts)), lastError);
    this.db.prepare("DELETE FROM actions WHERE session_id = ? AND id <= ?").run(sessionId, newest.id);
  }

  private summary(sessionId: string): DoneSummary | null {
    const row = this.db
      .prepare("SELECT counts, last_error FROM summaries WHERE session_id = ?")
      .get(sessionId) as SummaryRow | undefined;
    if (!row) return null;
    return {
      summary: JSON.parse(row.counts) as Record<string, number>,
      ...(row.last_error ? { lastError: row.last_error } : {}),
    };
  }

  /** Delete everything kept for a session. */
  forget(sessionId: string): void {
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM actions WHERE session_id = ?").run(sessionId);
      this.db.prepare("DELETE FROM summaries WHERE session_id = ?").run(sessionId);
    })();
  }

  /** Oldest first: a summary of the older actions when there are any, then the newest 50. */
  done(sessionId: string): DoneEntry[] {
    const rows = this.db
      .prepare(
        `SELECT action, args, ok, error FROM (
           SELECT id, action, args, ok, error FROM actions
           WHERE session_id = ?
           ORDER BY id DESC
           LIMIT ?
         ) ORDER BY id ASC`,
      )
      .all(sessionId, MAX_DONE) as ActionRow[];
    const summary = this.summary(sessionId);
    const actions = rows.map((row) => {
      const entry: DoneAction = {
        action: row.action,
        args: JSON.parse(row.args) as Record<string, unknown>,
        ok: row.ok === 1,
      };
      if (row.error) entry.error = row.error;
      return entry;
    });
    return summary ? [summary, ...actions] : actions;
  }

  close(): void {
    this.db.close();
  }
}

export function defaultMemoryPath(): string {
  return resolve(process.cwd(), ".wsi", "agent-memory.sqlite");
}

/** Attach this session's action log to a see() payload. */
export function viewWithDone(view: unknown, done: DoneEntry[]): unknown {
  if (view && typeof view === "object" && !Array.isArray(view)) {
    return { ...(view as Record<string, unknown>), done };
  }
  return { view, done };
}
