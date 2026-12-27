import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentServer } from "../agent-server.js";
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
