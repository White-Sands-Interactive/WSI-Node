import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { AgentServer } from "./agent-server.js";
import { ConnectionLostError, PlatformAuthError, ProtocolVersionError, SessionEndedError } from "./errors.js";
import { PROTOCOL_VERSION, SDK_VERSION, type Envelope } from "./protocol.js";
import type { AgentEvent } from "./types.js";

type FakePlatform = {
  url: string;
  received: Envelope[];
  sockets: WebSocket[];
  send: (envelope: Envelope) => void;
  /** Refuse every login from now on. */
  refuse: (error: HelloError) => void;
  /** Leave start_session unanswered. */
  hold: boolean;
  /** Drop this many sockets when they ask to resume. */
  dropResumes: number;
  close: () => Promise<void>;
};

type HelloError = { code: "AUTH" | "PROTOCOL"; message: string };

/** Speaks the connection-level protocol only; turns are answered by the test. */
async function fakePlatform(
  helloErr?: HelloError,
  startError?: string,
  forgetsSessions = false,
): Promise<FakePlatform> {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
  const received: Envelope[] = [];
  const sockets: WebSocket[] = [];

  wss.on("connection", (ws) => {
    sockets.push(ws);
    const reply = (envelope: Envelope) => ws.send(JSON.stringify(envelope));
    ws.on("message", (raw) => {
      const envelope = JSON.parse(raw.toString()) as Envelope;
      received.push(envelope);
      switch (envelope.type) {
        case "hello":
          if (helloErr) reply({ type: "hello_err", ...helloErr });
          else reply({ type: "hello_ok", accountName: "fake", protocolVersion: PROTOCOL_VERSION });
          return;
        case "start_session":
          if (platform.hold) return;
          if (startError) reply({ type: "error", sessionId: envelope.sessionId, message: startError });
          else reply({ type: "session_started", sessionId: envelope.sessionId });
          return;
        case "resume_session":
          if (platform.dropResumes > 0) {
            platform.dropResumes -= 1;
            ws.terminate();
            return;
          }
          if (forgetsSessions) reply({ type: "resume_err", sessionId: envelope.sessionId, message: "Session cannot be resumed" });
          else reply({ type: "session_resumed", sessionId: envelope.sessionId });
          return;
        case "stop_session":
          reply({ type: "session_stopped", sessionId: envelope.sessionId });
          return;
        case "ping":
          reply({ type: "pong", id: envelope.id });
          return;
        default:
          return;
      }
    });
  });

  const { port } = wss.address() as AddressInfo;
  const platform: FakePlatform = {
    hold: false,
    dropResumes: 0,
    url: `ws://127.0.0.1:${port}`,
    received,
    sockets,
    send: (envelope) => sockets.at(-1)?.send(JSON.stringify(envelope)),
    refuse: (error) => {
      helloErr = error;
    },
    close: () =>
      new Promise((resolve) => {
        for (const ws of sockets) ws.terminate();
        wss.close(() => resolve());
      }),
  };
  return platform;
}

const ADA = "3f6c2d1e-8b7a-4c5d-9e0f-1a2b3c4d5e6f";

class Pawn {
  see() {
    return {};
  }
  move(dx: number) {
    return { dx };
  }
}

async function waitFor(ready: () => boolean): Promise<void> {
  const start = Date.now();
  while (!ready()) {
    if (Date.now() - start > 5_000) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("platform connection", () => {
  let platform: FakePlatform | null = null;

  afterEach(async () => {
    await platform?.close();
    platform = null;
  });

  it("sends the protocol version and maps hello_err codes to typed errors", async () => {
    platform = await fakePlatform({ code: "PROTOCOL", message: "upgrade" });
    const outdated = new AgentServer({ platformKey: "pk_test", platformUrl: platform.url });
    await expect(outdated.start(new Pawn(), { playerId: ADA })).rejects.toBeInstanceOf(ProtocolVersionError);
    expect(platform.received[0]).toMatchObject({ type: "hello", protocolVersion: PROTOCOL_VERSION });
    await platform.close();

    platform = await fakePlatform({ code: "AUTH", message: "bad key" });
    const unauthorized = new AgentServer({ platformKey: "pk_wrong", platformUrl: platform.url });
    await expect(unauthorized.start(new Pawn(), { playerId: ADA })).rejects.toBeInstanceOf(PlatformAuthError);
  });

  it("reconnects, resumes with the session token, and finishes the turn on the new socket", async () => {
    platform = await fakePlatform();
    const events: string[] = [];
    const agents = new AgentServer({
      platformKey: "pk_test",
      platformUrl: platform.url,
      onEvent: (event) => events.push(event.type),
    });
    const agent = await agents.start(new Pawn(), { playerId: `  ${ADA}  `, goal: "Step" });
    const started = platform.received.find((envelope) => envelope.type === "start_session");
    if (started?.type !== "start_session") throw new Error("no start_session");
    expect(started.playerId).toBe(ADA);
    expect(started.goal).toBe("Step");

    platform.sockets[0]!.terminate();
    await waitFor(() => events.includes("reconnected"));
    expect(events).toContain("disconnected");
    expect(platform.sockets).toHaveLength(2);
    expect(platform.received).toContainEqual({
      type: "resume_session",
      sessionId: started.sessionId,
      sessionToken: started.sessionToken,
    });

    const turn = agent.turn({ timeoutMs: 5_000 });
    platform.send({
      type: "turn_result",
      sessionId: agent.sessionId,
      ok: true,
      action: "move",
      args: { dx: 1 },
      result: { dx: 1 },
      attempts: 1,
      usage: { promptTokens: 3, completionTokens: 2 },
    });
    await expect(turn).resolves.toEqual({
      action: "move",
      args: { dx: 1 },
      result: { dx: 1 },
      attempts: 1,
      usage: { promptTokens: 3, completionTokens: 2 },
    });
    await agents.close();
  });

  it("fails the turn in flight and later turns when the platform ends the session", async () => {
    platform = await fakePlatform();
    const events: { type: string; error?: string }[] = [];
    const agents = new AgentServer({ platformKey: "pk_test", platformUrl: platform.url });
    const agent = await agents.start(new Pawn(), { playerId: ADA });
    agent.on((event) => events.push(event as { type: string; error?: string }));

    const turn = agent.turn({ timeoutMs: 5_000 });
    platform.send({ type: "session_stopped", sessionId: agent.sessionId, error: "model request failed (503)" });
    await expect(turn).rejects.toBeInstanceOf(SessionEndedError);
    await expect(turn).rejects.toThrow("model request failed (503)");
    expect(events).toContainEqual({ type: "sessionEnded", sessionId: agent.sessionId, error: "model request failed (503)" });

    // A later turn fails at once instead of waiting out the timeout.
    const started = Date.now();
    await expect(agent.turn({ timeoutMs: 5_000 })).rejects.toBeInstanceOf(SessionEndedError);
    expect(Date.now() - started).toBeLessThan(1_000);

    // A new session for the same character plays normally.
    const next = await agents.start(new Pawn(), { playerId: ADA });
    const replay = next.turn({ timeoutMs: 5_000 });
    platform.send({
      type: "turn_result",
      sessionId: next.sessionId,
      ok: true,
      action: "move",
      args: { dx: 1 },
      result: { dx: 1 },
      attempts: 1,
      usage: { promptTokens: 1, completionTokens: 1 },
    });
    await expect(replay).resolves.toMatchObject({ action: "move" });
    await agents.close();
  });

  it("ends a session the platform forgot after a restart, without reconnecting again", async () => {
    platform = await fakePlatform(undefined, undefined, true);
    const events: string[] = [];
    const agents = new AgentServer({
      platformKey: "pk_test",
      platformUrl: platform.url,
      onEvent: (event) => events.push(event.type),
    });
    const agent = await agents.start(new Pawn(), { playerId: ADA });
    const turn = agent.turn({ timeoutMs: 5_000 });

    platform.sockets[0]!.terminate();
    await expect(turn).rejects.toBeInstanceOf(SessionEndedError);
    await waitFor(() => events.includes("reconnected"));
    expect(events).toContain("sessionEnded");
    await expect(agent.turn({ timeoutMs: 5_000 })).rejects.toBeInstanceOf(SessionEndedError);

    // The connection stays up: no further sockets after the one reconnect.
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(platform.sockets).toHaveLength(2);

    const next = await agents.start(new Pawn(), { playerId: ADA });
    expect(next.sessionId).not.toBe(agent.sessionId);
    await agents.close();
  });

  it("rejects start when the platform reports an unknown character", async () => {
    const message = `No character with ID ${ADA} for this game. Characters available: Inspector (6b1e2a30-0c1d-4e5f-8a9b-0c1d2e3f4a5b)`;
    platform = await fakePlatform(undefined, message);
    const agents = new AgentServer({ platformKey: "pk_test", platformUrl: platform.url });
    await expect(agents.start(new Pawn(), { playerId: ADA })).rejects.toThrow(message);
    expect(platform.received.some((envelope) => envelope.type === "stop_session")).toBe(true);
    await agents.close();
  });

  it("uses our address unless the game passes one, and never reads it from the environment", () => {
    const previous = process.env.WSI_PLATFORM_URL;
    process.env.WSI_PLATFORM_URL = "ws://127.0.0.1:1";
    try {
      const url = (options: object) =>
        (new AgentServer({ platformKey: "pk_test", ...options }) as unknown as { platformUrl: string }).platformUrl;
      expect(url({})).toBe("wss://api.whitesandsint.com");
      expect(url({ platformUrl: "ws://127.0.0.1:9" })).toBe("ws://127.0.0.1:9");
    } finally {
      if (previous === undefined) delete process.env.WSI_PLATFORM_URL;
      else process.env.WSI_PLATFORM_URL = previous;
    }
  });

  it("reports the package version", () => {
    const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    expect(SDK_VERSION).toBe(manifest.version);
  });

  it("emits subgoal events and keeps the active subgoals on the handle", async () => {
    platform = await fakePlatform();
    const agents = new AgentServer({ platformKey: "pk_test", platformUrl: platform.url });
    const agent = await agents.start(new Pawn(), { playerId: ADA });
    const events: AgentEvent[] = [];
    agent.on((event) => events.push(event));
    const sessionId = agent.sessionId;
    const subgoal = (action: string, args: Record<string, unknown>, error?: string) =>
      platform!.send({ type: "session_event", sessionId, event: "subgoal", action, args, ...(error ? { error } : {}) });

    subgoal("add_subgoal", { id: "1", objective: "Find wood" });
    subgoal("add_subgoal", { id: "2", objective: "Build a raft" });
    for (let note = 1; note <= 6; note += 1) subgoal("update_subgoal", { id: "1", progress: `note ${note}` });
    subgoal("complete_subgoal", { id: "2" });
    subgoal("complete_subgoal", { id: "9" }, "no active subgoal with id 9");
    await waitFor(() => events.length === 10);

    expect(events[0]).toEqual({
      type: "subgoal", sessionId, action: "add_subgoal", args: { id: "1", objective: "Find wood" },
    });
    expect(events[9]).toMatchObject({ type: "subgoal", error: "no active subgoal with id 9" });
    const active = agent.subgoals();
    expect(active).toEqual([
      { id: "1", objective: "Find wood", progress: ["note 2", "note 3", "note 4", "note 5", "note 6"] },
    ]);
    active[0]!.progress.push("changed by the game");
    expect(agent.subgoals()[0]!.progress).toHaveLength(5);
    await agents.close();
  });

  it("rejects maxActions outside 1 to 4 before connecting", async () => {
    platform = await fakePlatform();
    const agents = new AgentServer({ platformKey: "pk_test", platformUrl: platform.url });
    for (const maxActions of [0, 5, 1.5, Number.NaN]) {
      await expect(agents.start(new Pawn(), { playerId: ADA, maxActions })).rejects.toThrow("maxActions must be from 1 to 4");
    }
    expect(platform.sockets).toHaveLength(0);
    await agents.start(new Pawn(), { playerId: ADA, maxActions: 4 });
    expect(platform.received.find((envelope) => envelope.type === "start_session")).toMatchObject({ maxActions: 4 });
    await agents.close();
  });

  it("ends the session on a stop nobody asked for, even without a reason", async () => {
    platform = await fakePlatform();
    const events: AgentEvent[] = [];
    const agents = new AgentServer({ platformKey: "pk_test", platformUrl: platform.url, onEvent: (event) => events.push(event) });
    const agent = await agents.start(new Pawn(), { playerId: ADA });
    const turn = agent.turn({ timeoutMs: 5_000 });
    expect(agent.isBusy()).toBe(true);
    platform.send({ type: "session_stopped", sessionId: agent.sessionId });
    await expect(turn).rejects.toBeInstanceOf(SessionEndedError);
    expect(agent.isBusy()).toBe(false);
    expect(events.filter((event) => event.type === "sessionEnded")).toHaveLength(1);

    const asked = await agents.start(new Pawn(), { playerId: ADA });
    await asked.stop();
    expect(events.filter((event) => event.type === "sessionEnded")).toHaveLength(1);
    await agents.close();
  });

  it("a socket that drops during a resume is replaced once", async () => {
    platform = await fakePlatform();
    const events: string[] = [];
    const agents = new AgentServer({ platformKey: "pk_test", platformUrl: platform.url, onEvent: (event) => events.push(event.type) });
    const agent = await agents.start(new Pawn(), { playerId: ADA });
    platform.dropResumes = 1;
    platform.sockets[0]!.terminate();
    await waitFor(() => events.includes("reconnected"));
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(platform.sockets).toHaveLength(3);
    expect(events).toEqual(["disconnected", "disconnected", "reconnected"]);

    const turn = agent.turn({ timeoutMs: 5_000 });
    platform.send({ type: "turn_result", sessionId: agent.sessionId, ok: true, action: "move" });
    await expect(turn).resolves.toMatchObject({ action: "move" });
    await agents.close();
  });

  it("a resume wait ends with its socket, so it cannot close a later one", async () => {
    platform = await fakePlatform();
    const events: string[] = [];
    const agents = new AgentServer({ platformKey: "pk_test", platformUrl: platform.url, onEvent: (event) => events.push(event.type) });
    const agent = await agents.start(new Pawn(), { playerId: ADA });
    platform.dropResumes = 1;
    platform.sockets[0]!.terminate();
    await waitFor(() => events.filter((type) => type === "disconnected").length === 2);
    await agent.stop();
    await waitFor(() => events.includes("reconnected"));
    const { connection } = agents as unknown as { connection: { pending: Map<string, unknown> } };
    expect([...connection.pending.keys()]).toEqual([]);
    await agents.close();
  });

  it("interrupt frees a waiting start, does not reconnect, and leaves a waiting turn alone", async () => {
    platform = await fakePlatform();
    const events: string[] = [];
    const agents = new AgentServer({ platformKey: "pk_test", platformUrl: platform.url, onEvent: (event) => events.push(event.type) });
    const agent = await agents.start(new Pawn(), { playerId: ADA });
    let settled = false;
    const turn = agent.turn({ timeoutMs: 5_000 }).finally(() => {
      settled = true;
    });
    turn.catch(() => undefined);
    platform.hold = true;
    const blocked = agents.start(new Pawn(), { playerId: ADA });
    blocked.catch(() => undefined);
    await waitFor(() => platform!.received.filter((envelope) => envelope.type === "start_session").length === 2);

    agents.interrupt();
    await expect(blocked).rejects.toThrow("platform connection closed");
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(platform.sockets).toHaveLength(1);
    expect(events).toEqual([]);
    expect(settled).toBe(false);
    expect(agent.isBusy()).toBe(true);

    const started = Date.now();
    await agents.close();
    expect(Date.now() - started).toBeLessThan(1_000);
    await expect(turn).rejects.toThrow("session stopped");
  });

  it("emits connectionLost once and fails turns at once when the login is refused on reconnect", async () => {
    platform = await fakePlatform();
    const events: AgentEvent[] = [];
    const agents = new AgentServer({ platformKey: "pk_test", platformUrl: platform.url, onEvent: (event) => events.push(event) });
    const agent = await agents.start(new Pawn(), { playerId: ADA });
    const turn = agent.turn({ timeoutMs: 5_000 });
    platform.refuse({ code: "AUTH", message: "key revoked" });
    platform.sockets[0]!.terminate();
    await expect(turn).rejects.toBeInstanceOf(ConnectionLostError);
    await expect(agent.turn({ timeoutMs: 5_000 })).rejects.toBeInstanceOf(ConnectionLostError);
    expect(events.filter((event) => event.type === "connectionLost")).toEqual([{ type: "connectionLost", error: "key revoked" }]);
    await agents.close();
  });
});
