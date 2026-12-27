import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentServer } from "../agent-server.js";
import { SessionMemory } from "../memory.js";
import type { AgentEvent } from "../types.js";
import type { ModelClient } from "./model.js";
import { createTestPlatform } from "./test-platform.js";

class Counter {
  x = 0;

  see() {
    return { x: this.x };
  }

  move(dx: number) {
    this.x += dx;
    return { x: this.x };
  }
}

const ADA = "3f6c2d1e-8b7a-4c5d-9e0f-1a2b3c4d5e6f";

/** Step fake time in small slices until the promise settles. */
async function settle<T>(promise: Promise<T>, maxMs = 10_000): Promise<T> {
  let done = false;
  const tracked = promise.finally(() => {
    done = true;
  });
  tracked.catch(() => undefined);
  for (let elapsed = 0; !done && elapsed < maxMs; elapsed += 10) {
    await vi.advanceTimersByTimeAsync(10);
  }
  return tracked;
}

describe("SessionLoop wait", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps waiting when no turn() comes for longer than the MCP request timeout", async () => {
    // Only fake timers, so the in-memory MCP transport still runs.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const world = new Counter();
    const agents = new AgentServer({
      inline: createTestPlatform([
        { name: "move", arguments: { dx: 1 } },
        { name: "move", arguments: { dx: 2 } },
      ]),
    });
    const agent = await settle(agents.start(world, { playerId: ADA }));

    const first = await settle(agent.turn({ timeoutMs: 8_000 }));
    expect(first.action).toBe("move");

    // The MCP SDK's default request timeout is 60 s. Sit idle past it.
    await vi.advanceTimersByTimeAsync(70_000);

    const result = await settle(agent.turn({ timeoutMs: 8_000 }));
    expect(result.args).toEqual({ dx: 2 });
    expect(world.x).toBe(3);
    await settle(agents.close());
  });
});

describe("createTestPlatform", () => {
  const usage = { promptTokens: 1, completionTokens: 1 };

  it("plays subgoal calls without spending the move or the retry", async () => {
    const world = new Counter();
    const events: AgentEvent[] = [];
    const agents = new AgentServer({
      memoryPath: false,
      onEvent: (event) => events.push(event),
      inline: createTestPlatform([
        { name: "add_subgoal", arguments: { objective: " Reach five " } },
        { name: "update_subgoal", arguments: { id: 1, progress: "started" } },
        { name: "complete_subgoal", arguments: { id: "7" } },
        { name: "move", arguments: { dx: 1 } },
        { name: "complete_subgoal", arguments: { id: "1" } },
        { name: "move", arguments: { dx: 2 } },
      ]),
    });
    const agent = await agents.start(world);
    expect((await agent.turn()).attempts).toBe(1);
    expect(agent.subgoals()).toEqual([{ id: "1", objective: "Reach five", progress: ["started"] }]);
    expect(events.filter((event) => event.type === "subgoal").map((event) => ("error" in event ? event.error : null))).toEqual([
      null, null, "no active subgoal with id 7",
    ]);
    await agent.turn();
    expect(agent.subgoals()).toEqual([]);
    expect(world.x).toBe(3);
    await agents.close();
  });

  it("offers no subgoal tools with subgoals: false", async () => {
    const offered: string[][] = [];
    const model: ModelClient = {
      async decide({ tools }) {
        offered.push(tools.map((tool) => tool.name));
        return { toolCall: { name: "move", arguments: { dx: 1 } }, usage };
      },
    };
    const agents = new AgentServer({ memoryPath: false, inline: createTestPlatform(model) });
    await (await agents.start(new Counter(), { subgoals: false })).turn();
    await (await agents.start(new Counter())).turn();
    expect(offered).toEqual([["move"], ["move", "add_subgoal", "update_subgoal", "complete_subgoal"]]);
    await agents.close();
  });

  it("plays several actions in one turn, up to maxActions, and stops at the first that fails", async () => {
    class Fragile extends Counter {
      crash() {
        throw new Error("crashed");
      }
    }
    const world = new Fragile();
    const move = { name: "move", arguments: { dx: 1 } };
    const agents = new AgentServer({
      memoryPath: false,
      inline: createTestPlatform([[move, move, move], [move, { name: "crash", arguments: {} }, move], move]),
    });
    const agent = await agents.start(world, { maxActions: 2 });
    const first = await agent.turn();
    expect(first.steps).toHaveLength(2);
    expect(world.x).toBe(2);
    const second = await agent.turn();
    expect(second.action).toBe("move");
    expect(second.steps).toMatchObject([{ action: "move" }, { action: "crash", error: "crashed" }]);
    expect((await agent.turn()).steps).toBeUndefined();
    await agents.close();
  });

  it("fails the turn, not the session, when the model throws", async () => {
    let calls = 0;
    const model: ModelClient = {
      async decide() {
        calls += 1;
        if (calls === 1) throw new Error("rate limited");
        return { toolCall: { name: "move", arguments: { dx: 1 } }, usage };
      },
    };
    const agents = new AgentServer({ memoryPath: false, inline: createTestPlatform(model) });
    const agent = await agents.start(new Counter());
    await expect(agent.turn()).rejects.toThrow("model request failed: rate limited");
    await expect(agent.turn({ timeoutMs: 2_000 })).resolves.toMatchObject({ action: "move" });
    await agents.close();
  });

  it("deletes a session's history when it stops", async () => {
    const memoryPath = join(mkdtempSync(join(tmpdir(), "wsi-agent-")), "memory.sqlite");
    const agents = new AgentServer({ memoryPath, inline: createTestPlatform([{ name: "move", arguments: { dx: 1 } }]) });
    const agent = await agents.start(new Counter());
    await agent.turn();
    const file = new SessionMemory(memoryPath);
    expect(file.done(agent.sessionId)).toHaveLength(1);
    await agent.stop();
    expect(file.done(agent.sessionId)).toEqual([]);
    file.close();
    await agents.close();
  });
});
