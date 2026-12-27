import { describe, expect, it } from "vitest";
import type { AgentServer } from "./agent-server.js";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { reflectPlayer, type PlayerTool } from "./reflect.js";
import type { AgentHandle, TurnResult } from "./types.js";
import { ConnectionLostError, SessionEndedError, TurnTimeoutError } from "./errors.js";
import { World, type Body, type Position, type WorldEvent } from "./world.js";

type Step = [string, Record<string, unknown>?];
type Started = {
  options: Record<string, unknown>;
  tools: Map<string, PlayerTool>;
  views: Record<string, unknown>[];
  observed: string[];
  turns: number;
  stops: number;
  /** How often this character's session was opened. */
  starts: number;
};

/**
 * A stand-in AgentServer whose agents play a scripted list of tool calls, one per turn.
 * `fail` is asked before each turn, and a turn it returns an error for fails.
 */
function fakeServer(scripts: Record<string, Step[]> = {}, fail: (turn: number, starts: number) => Error | undefined = () => undefined) {
  const started: Record<string, Started> = {};
  const server = {
    async start(player: object, options: Record<string, unknown>): Promise<AgentHandle> {
      const name = String(options.name);
      const { see, actions } = reflectPlayer(player);
      const record = (started[name] ??= { options, tools: new Map(), views: [], observed: [], turns: 0, stops: 0, starts: 0 });
      for (const action of actions) record.tools.set(action.name, action);
      record.starts += 1;
      const { starts } = record;
      return {
        sessionId: `${name}-${starts}`,
        async turn(): Promise<TurnResult> {
          record.turns += 1;
          const failure = fail(record.turns, starts);
          if (failure) throw failure;
          record.views.push((await see.invoke({})) as Record<string, unknown>);
          const [action, args = {}] = scripts[name]?.shift() ?? ["idle"];
          const result = await record.tools.get(action)!.invoke(args);
          return { action, args, result, attempts: 1, usage: { promptTokens: 10, completionTokens: 2 } };
        },
        stop: async () => void (record.stops += 1),
        on: () => () => undefined,
        observe: (text: string) => void record.observed.push(text),
        relationships: () => ({}),
        subgoals: () => [],
        isBusy: () => false,
      };
    },
  };
  const act = (name: string, action: string, args: Record<string, unknown> = {}) =>
    started[name]!.tools.get(action)!.invoke(args) as Promise<Record<string, unknown>>;
  return { server: server as unknown as AgentServer, started, act };
}

function body(x: number, y: number): Body & { at: Position; said: string[]; played: [string, number?][] } {
  return {
    at: { x, y },
    said: [],
    played: [],
    getPosition() {
      return this.at;
    },
    async moveTo(goal: Position) {
      await new Promise((resolve) => setTimeout(resolve, 30));
      this.at = goal;
      return true;
    },
    walkToward(goal: Position) {
      this.at = goal;
    },
    emote(name: string, seconds?: number) {
      this.played.push([name, seconds]);
    },
    stop() {},
    say(text: string) {
      this.said.push(text);
    },
  };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(label: string, ready: () => boolean, ms = 6_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await wait(10);
  }
}

describe.concurrent("World", () => {
  it("gives a character a view, standard actions, and turns only when something happens", async () => {
    const { server, started } = fakeServer({ Mia: [["say", { text: "Hi Alex!", to: "Alex" }], ["use", { thing: "stove", activity: "cook" }], ["go_to", { place: "beach" }]] });
    const world = new World(server, { name: "Test Town", idleSeconds: 600, needs: { food: { perMinute: 1, start: 40 } } });
    world.addPlace("cafe", { description: "A cafe", position: { x: 0, y: 0 } });
    world.addPlace("beach", { description: "The beach", position: { x: 200, y: 0 } });
    world.addThing("stove", { place: "cafe", position: { x: 2, y: 0 }, activities: { cook: { description: "Cook a meal", seconds: 0.1, effects: { food: 50 }, gives: "meal" } } });
    const miaBody = body(0, 0);
    const mia = await world.addCharacter({ id: "mia-id", name: "Mia", body: miaBody, home: "cafe" });
    mia.wake = null;
    let alex: Position = { x: 60, y: 0 };
    world.addPerson({ name: "Alex", getPosition: () => alex });
    const speech: string[] = [];
    world.on((event) => {
      if (event.type === "speech") speech.push(`${event.speaker}>${event.to}: ${event.text}`);
    });
    world.start();

    const options = started.Mia!.options;
    expect(options.playerId).toBe("mia-id");
    expect(options.memory).toBe(true);
    expect(options.subgoals).toBe(false);
    expect(String(options.instructions)).toContain("cafe: A cafe (your home)");

    // Out of earshot: nobody hears, nobody gets a turn.
    expect(world.say("Alex", "Anyone there?")).toBe(0);
    await wait(700);
    expect(started.Mia!.turns).toBe(0);

    // Walking up is noticed, and speaking gets an answer.
    alex = { x: 5, y: 0 };
    await wait(700);
    expect(started.Mia!.observed).toContain("Alex walked up to you.");
    world.say("Alex", "Hello!");
    await wait(900);
    expect(miaBody.said).toEqual(["Hi Alex!"]);
    expect(speech.at(-1)).toBe("Mia>Alex: Hi Alex!");
    const view = started.Mia!.views[0]!;
    expect((view.you as { at: string }).at).toBe("cafe");
    expect(view.why_you_are_acting_now).toContain('Alex said to you: "Hello!"');
    expect((view.people_nearby as { name: string; who: string }[])[0]).toMatchObject({ name: "Alex", who: "player" });
    expect((view.things_here as { thing: string }[])[0]!.thing).toBe("stove");

    // The next turn cooks; finishing is a new reason to act, and that turn walks to the beach.
    mia.notice("test: act again", { urgent: true });
    await wait(1200);
    expect(mia.carrying).toContain("meal");
    expect(mia.needs.food).toBeGreaterThan(85);
    await wait(4000);
    expect(mia.place()).toBe("beach");
    world.stop();
  }, 15_000);

  it("matches the guide, actions and view every SDK shares", async () => {
    const { server, started } = fakeServer();
    const world = new World(server, {
      name: "Sandy Shores",
      about: "A small beach town.",
      rules: "Be kind.",
      clock: () => "Tuesday 14:30",
      needs: { food: { perMinute: 1, start: 40 } },
    });
    world.addPlace("cafe", { description: "Mia's cafe", position: { x: 0, y: 0 } });
    world.addPlace("pier", { position: { x: 200, y: 0 } });
    world.addThing("juke_box", { place: "cafe", position: { x: 2, y: 0 }, activities: { dance: { description: "Dance", status: "dancing", shared: true } } });
    world.addThing("stove", {
      place: "cafe",
      position: { x: 4, y: 0 },
      activities: { cook: { description: "Cook a meal", needs: "flour" }, clean: { description: "Clean it" } },
    });
    const mia = await world.addCharacter({ id: "mia-id", name: "Mia", body: body(0, 0), home: "cafe", instructions: "Speak softly.", carrying: ["coffee"] });
    const finn = await world.addCharacter({ id: "finn-id", name: "Finn", body: body(10.4, 0) });
    finn.setStatus("fishing");
    world.things.get("stove")!.usedBy = "Finn";
    world.addPerson({ name: "Alex", getPosition: () => ({ x: 0, y: 5 }) });
    world.personActivity("Alex", "juke_box", "dance");
    const actual = {
      guide: started.Mia!.options.instructions,
      actions: [...started.Mia!.tools.values()].map(({ name, descriptor }) => ({
        name,
        description: descriptor.description,
        args: Object.entries((descriptor.inputSchema.properties ?? {}) as Record<string, { enum?: string[] }>)
          .map(([arg, schema]) => (schema.enum ? { name: arg, enum: schema.enum } : { name: arg })),
      })),
      view: mia.view(),
    };
    expect(actual).toEqual(JSON.parse(readFileSync(new URL("./world-fixture.json", import.meta.url), "utf8")));
  });

  it("does shared activities, invitations, walks and gifts together with players", async () => {
    const { server, started, act } = fakeServer();
    const world = new World(server, { name: "Test Town", followSeconds: 1.5 });
    world.addPlace("plaza", { position: { x: 0, y: 0 }, radius: 20 });
    world.addPlace("pier", { position: { x: 100, y: 0 }, radius: 20 });
    let finished = "";
    world.addThing("boombox", {
      place: "plaza",
      position: { x: 2, y: 0 },
      activities: {
        dance: { description: "Dance", seconds: 0.3, shared: true, emote: "dance", done: (who, thing) => void (finished = `${who.name} ${thing.id}`) },
      },
    });
    world.addThing("bed", { place: "plaza", position: { x: -5, y: 0 }, activities: { sleep: { description: "Sleep", seconds: 0.1 } } });
    world.addThing("rod", { place: "pier", position: { x: 100, y: 0 }, activities: { fish: { description: "Fish", seconds: 0.3, shared: true, gives: "fish" } } });
    const junoBody = body(0, 5);
    const juno = await world.addCharacter({
      id: "juno",
      name: "Juno",
      body: junoBody,
      actions: [{ name: "spin", description: "Spin around", args: { times: z.number() }, run: (who, { times }) => `${who.name} spins ${times} times` }],
    });
    const finn = await world.addCharacter({ id: "finn", name: "Finn", body: body(60, 0) });
    let alex: Position = { x: 1, y: 1 };
    world.addPerson({ name: "Alex", getPosition: () => alex });
    world.addPerson({ name: "Al", getPosition: () => null });
    const events: WorldEvent[] = [];
    world.on((event) => void events.push(event));
    const saw = (name: string) => started[name]!.observed;

    expect(await act("Juno", "spin", { times: 2 })).toBe("Juno spins 2 times");
    await expect(act("Juno", "go_to", { place: "moon" })).rejects.toThrow(/plaza.*pier/);

    // A player starts dancing. Juno joins, and they dance together.
    world.personActivity("Alex", "boombox", "dance");
    expect(saw("Juno")).toContain("Alex started dance at the boombox.");
    expect(await act("Juno", "join", { person: "alex" })).toEqual({ started: "dance", takes_seconds: 0.3, with: "Alex" });
    expect(saw("Juno")).toContain("You and Alex are dance together at the boombox.");
    // Someone with a similar name leaving changes nothing.
    world.removePerson("Al");
    world.checkTogether(world.things.get("boombox")!);
    expect(events.filter((event) => event.type === "together")).toEqual([
      { type: "together", character: "Juno", person: "Alex", thing: "boombox", activity: "dance" },
    ]);
    expect(junoBody.played).toEqual([["dance", 0.3]]);
    await until("the dance", () => saw("Juno").includes("You finished: dance at boombox, together with Alex."));
    expect(finished).toBe("Juno boombox");

    world.personActivity("Alex", null);
    await expect(act("Juno", "join", { person: "Alex" })).rejects.toThrow("Alex is not doing anything you can join");
    await expect(act("Juno", "invite", { person: "Alex", thing: "bed", activity: "sleep" })).rejects.toThrow("sleep is not something you can do together");

    // Finn invites Alex fishing: he goes and starts, then Alex arrives and joins.
    expect((await act("Finn", "invite", { person: "Alex", thing: "rod", activity: "fish" })).invited).toBe("Alex");
    expect(events).toContainEqual({ type: "invite", from: "Finn", to: "Alex", thing: "rod", activity: "fish", place: "pier", text: "fish" });
    await until("Finn to start", () => finn.status === "fish");
    alex = { x: 99, y: 1 };
    world.personActivity("Alex", "rod", "fish");
    expect(saw("Finn")).toContain("You and Alex are fish together at the rod.");
    await until("a fish", () => finn.carrying.includes("fish"));
    world.personActivity("Alex", null);

    // give walks over by itself.
    alex = { x: 70, y: 0 };
    expect(await act("Finn", "give", { item: "fish", to: "Alex" })).toEqual({ walking_to: "Alex", will_give: "fish" });
    await until("the gift", () => saw("Finn").includes("You walked over and gave fish to Alex."));
    expect(world.people.get("Alex")!.carrying).toEqual(["fish"]);

    // follow keeps up, and ends after followSeconds.
    alex = { x: 40, y: 0 };
    expect(await act("Juno", "follow", { person: "Alex" })).toEqual({ following: "Alex", for_seconds: 1.5 });
    await until("Juno to catch up", () => Math.abs(junoBody.at.x - alex.x) < 8);
    await until("the walk to end", () => saw("Juno").includes("You stopped walking with Alex."));
    expect(events.filter((event) => event.type === "follow").map((event) => event.type === "follow" && event.on)).toEqual([true, false]);
    expect(juno.status).toBe(null);
  }, 15_000);

  it("retries a failed turn soon, and takes no turns while nobody is there", async () => {
    const { server, started } = fakeServer({}, (turn) => (turn <= 2 ? new Error("vendor reset") : undefined));
    const world = new World(server, { name: "Test Town", idleSeconds: 600, retrySeconds: 0.1 });
    const juno = await world.addCharacter({ id: "juno", name: "Juno", body: body(0, 0) });
    juno.wake = 0;
    world.start();
    await wait(700);
    expect(started.Juno!.turns).toBe(0);
    world.addPerson({ name: "Alex", getPosition: () => null });
    await until("a third try", () => started.Juno!.turns === 3);
    await until("success", () => juno.failures === 0);
    world.stop();
  }, 10_000);

  it("keeps trying to open a session, and stops when the connection is lost", async () => {
    let refuse = true;
    const { server, started } = fakeServer({}, (turn, starts) =>
      starts === 1 ? new SessionEndedError("ended") : turn >= 3 ? new ConnectionLostError("gone") : undefined,
    );
    const start = server.start.bind(server);
    server.start = async (...args) => {
      if (started.Juno && refuse) {
        refuse = false;
        throw new Error("platform restarting");
      }
      return await start(...args);
    };
    const warnings: string[] = [];
    const world = new World(server, { name: "Test Town", idleSeconds: 0.01, retrySeconds: 0.01, pauseWhenEmpty: false, warn: (text) => void warnings.push(text) });
    const juno = await world.addCharacter({ id: "juno", name: "Juno", body: body(0, 0) });
    juno.wake = 0;
    world.start();
    await until("the world to stop", () => warnings.some((text) => text.startsWith("stopped giving turns")));
    expect(started.Juno!.starts).toBe(2);
    expect(warnings.some((text) => text.includes("new session failed: platform restarting"))).toBe(true);
    const { turns } = started.Juno!;
    await wait(700);
    expect(started.Juno!.turns).toBe(turns);
  }, 10_000);

  it("starts a new session when the platform ends one, or after turns keep timing out", async () => {
    for (const failure of [new SessionEndedError("The platform ended this session"), new TurnTimeoutError("turn() timed out after 10ms")]) {
      const { server, started } = fakeServer({}, (_turn, starts) => (starts === 1 ? failure : undefined));
      const world = new World(server, { name: "Test Town", idleSeconds: 0.01, retrySeconds: 0.01, turnsPerMinute: 6000, pauseWhenEmpty: false });
      const events: WorldEvent[] = [];
      world.on((event) => void events.push(event));
      const mia = await world.addCharacter({ id: "mia-id", name: "Mia", body: body(0, 0) });
      mia.wake = 0;
      world.start();
      await until("a turn", () => events.some((event) => event.type === "turn" && event.ok));
      world.stop();
      expect(events).toContainEqual({ type: "restarted", character: "Mia" });
      expect(started.Mia!.options.playerId).toBe("mia-id");
      expect([started.Mia!.starts, started.Mia!.stops]).toEqual([2, 1]);
      expect(mia.agent.sessionId).toBe("Mia-2");
    }
  }, 20_000);

  it("pause stops turns and resume opens a new session", async () => {
    const { server, started } = fakeServer();
    const world = new World(server, { name: "Test Town", idleSeconds: 0.01, turnsPerMinute: 6000, pauseWhenEmpty: false });
    const mia = await world.addCharacter({ id: "mia-id", name: "Mia", body: body(0, 0) });
    const record = started.Mia!;
    mia.wake = 0;
    world.start();
    await until("a turn", () => record.turns > 0);
    await world.pause();
    const { turns } = record;
    await wait(700);
    expect([record.turns, record.stops, record.starts]).toEqual([turns, 1, 1]);
    await world.resume();
    expect(record.starts).toBe(2);
    await until("another turn", () => record.turns > turns);
    world.stop();
  }, 10_000);
});
