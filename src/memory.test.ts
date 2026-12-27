import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SessionMemory, viewWithDone } from "./memory.js";

describe("SessionMemory", () => {
  it("returns one session's actions oldest first", () => {
    const memory = new SessionMemory(join(mkdtempSync(join(tmpdir(), "wsi-memory-")), "memory.sqlite"));
    memory.record("ada", "Ada", { action: "cross", args: { passenger: "goat" }, ok: true });
    memory.record("ada", "Ada", { action: "cross", args: { passenger: "wolf" }, ok: false, error: "wrong bank" });
    memory.record("bea", "Bea", { action: "move", args: { dx: 1 }, ok: true });

    expect(memory.done("ada")).toEqual([
      { action: "cross", args: { passenger: "goat" }, ok: true },
      { action: "cross", args: { passenger: "wolf" }, ok: false, error: "wrong bank" },
    ]);
    expect(memory.done("bea")).toEqual([{ action: "move", args: { dx: 1 }, ok: true }]);
    memory.close();
  });

  it("folds actions past the newest 50 into one summary", () => {
    const memory = new SessionMemory(join(mkdtempSync(join(tmpdir(), "wsi-memory-")), "memory.sqlite"));
    for (let i = 0; i < 50; i += 1) {
      memory.record("ada", "Ada", { action: i === 1 ? "chop" : "move", args: { dx: i }, ok: i !== 1, ...(i === 1 ? { error: "no axe" } : {}) });
    }
    expect(memory.done("ada")).toHaveLength(50);
    for (let i = 50; i < 55; i += 1) memory.record("ada", "Ada", { action: "move", args: { dx: i }, ok: true });

    const done = memory.done("ada");
    expect(done).toHaveLength(51);
    expect(done[0]).toEqual({ summary: { move: 4, chop: 1 }, lastError: "no axe" });
    expect(done[1]).toMatchObject({ args: { dx: 5 } });
    expect(done[50]).toMatchObject({ args: { dx: 54 } });
    memory.close();
  });

  it("forgets one session and keeps the others", () => {
    const memory = new SessionMemory(join(mkdtempSync(join(tmpdir(), "wsi-memory-")), "memory.sqlite"));
    for (let i = 0; i < 60; i += 1) memory.record("ada", "Ada", { action: "move", args: {}, ok: true });
    memory.record("bea", "Bea", { action: "move", args: {}, ok: true });
    memory.forget("ada");
    expect(memory.done("ada")).toEqual([]);
    expect(memory.done("bea")).toHaveLength(1);
    memory.close();
  });

  it("adds done onto an object view", () => {
    expect(viewWithDone({ boat: "near" }, [])).toEqual({ boat: "near", done: [] });
    expect(viewWithDone("plain", [])).toEqual({ view: "plain", done: [] });
  });
});
