/**
 * World: a living world on top of the agent player.
 *
 * A game describes its world once: places, things characters can use, and the
 * characters themselves. World turns that into what each character sees and
 * can do, decides when a character needs a turn, and carries speech and
 * events between characters and human players. The game does not write a view
 * or an action per character. Who a character is comes from its story in the
 * White Sands web app.
 *
 * World behaves the same in all five SDKs: the guide text, the action names,
 * the view, the events and the defaults match. It uses no engine API: a body is
 * any object with getPosition, moveTo, stop and say.
 */
import { z, type ZodRawShape } from "zod";
import type { AgentServer } from "./agent-server.js";
import { ConnectionLostError, SessionEndedError, TurnTimeoutError } from "./errors.js";
import { bindDynamic } from "./reflect.js";
import type { AgentHandle, TurnResult } from "./types.js";

/** Turns in a row that may time out before the character gets a new session. */
const RESTART_AFTER_TIMEOUTS = 3;

export type Position = { x: number; y: number; z?: number };

export type Body = {
  getPosition(): Position;
  /** Walk to a position. Resolves true on arrival, false if interrupted or unreachable. */
  moveTo(goal: Position): Promise<boolean>;
  stop(): void;
  /** Show a spoken line. May return the text as shown, when the game filters it. */
  say(text: string, towards?: Position): string | void;
  /** Take a few steps towards a position without waiting. follow uses it to keep up smoothly. */
  walkToward?(goal: Position): void;
  /** seconds is set when an activity plays the emote for its whole length. */
  emote?(name: string, seconds?: number): void;
  face?(position: Position): void;
  setStatus?(status: string | null): void;
  emotes?: string[];
};

export type Activity = {
  description: string;
  /** How long it takes. Default 5. */
  seconds?: number;
  /** Shown while it runs, such as "making coffee". Defaults to the activity name. */
  status?: string;
  /** Change to the character's needs when it finishes, such as { food: 40 }. */
  effects?: Record<string, number>;
  /** An item the character carries afterwards. */
  gives?: string;
  /** An item the character must carry. It is used up. */
  needs?: string;
  /** Emote played while it runs. */
  emote?: string;
  /** Called when it finishes. */
  done?: (character: Character, thing: Thing) => void;
  /**
   * Several people can do it at the same time, and doing it at the same time
   * as someone else is noticed as doing it together. Default false: one user at a time.
   */
  shared?: boolean;
};

/** An action only this game has. One with the name of a standard action replaces it. */
export type CharacterAction = {
  name: string;
  description: string;
  args?: ZodRawShape;
  run: (character: Character, args: Record<string, unknown>) => unknown;
};

export type WorldOptions = {
  name: string;
  /** One or two sentences about the world, for every character. */
  about?: string;
  /** Extra rules of the game, in plain words. */
  rules?: string;
  /** The time of day as text, such as "Tuesday 14:30, afternoon". */
  clock?: () => string;
  /** How far speech carries, and how far a character sees. Defaults 35 and 80. */
  hearing?: number;
  sight?: number;
  /** A character with nothing to react to gets a turn about this often, in seconds. Default 45. */
  idleSeconds?: number;
  /** Idle turns are this many times rarer when no human is within activeRadius. Defaults 3 and 120. */
  farSlowdown?: number;
  activeRadius?: number;
  /** A character with no human within activeRadius waits this long before a turn for something it did itself. Default 20. 0 turns it off. */
  farDelay?: number;
  /** A human who comes this close is noticed. Default 12. 0 turns it off. */
  greetDistance?: number;
  /** Cap on turns per minute for the whole world. Default 30. */
  turnsPerMinute?: number;
  /** Actions per turn, 1 to 4. Default 3. */
  maxActions?: number;
  /** Needs every character has. 100 is satisfied, 0 is desperate. perMinute is how fast it falls. */
  needs?: Record<string, { perMinute: number; start?: number }>;
  /** Each character replies at most chatReplies times per chatPause seconds to another character. Defaults 2 and 90. */
  chatReplies?: number;
  chatPause?: number;
  /** Keep memory and relationships on the platform. Default true. */
  memory?: boolean;
  /** No turns at all while no human is in the world, so an empty world spends nothing. Default true. */
  pauseWhenEmpty?: boolean;
  /**
   * After a failed turn, wait this long before the next try. Each further failure
   * in a row waits three times longer, up to idleSeconds. Default 3.
   */
  retrySeconds?: number;
  /** How long follow keeps walking with someone. Default 120. */
  followSeconds?: number;
  /** Receives warnings. */
  warn?: (message: string) => void;
};

export type WorldEvent =
  | { type: "speech"; speaker: string; text: string; to?: string }
  | { type: "status"; character: string; status: string | null }
  | { type: "relationship"; character: string; about: string; affinity: number; label: string; change: number; because: string }
  | { type: "memory"; character: string; about: string; note: string }
  | { type: "action"; character: string; action: string; args: Record<string, unknown> }
  | { type: "thinking"; character: string; on: boolean }
  | { type: "give"; from: string; to: string; item: string }
  | { type: "emote"; character: string; emote: string }
  | { type: "turn"; character: string; ok: boolean; result?: TurnResult; error?: string }
  /** A character and a player do a shared activity at the same time. */
  | { type: "together"; character: string; person: string; thing: string; activity: string }
  /** A character invites a player to do something with it. */
  | { type: "invite"; from: string; to: string; thing: string; activity: string; place?: string; text: string }
  /** A character started or stopped walking with someone. */
  | { type: "follow"; character: string; person: string; on: boolean }
  /** The character's session ended and a new one was started. */
  | { type: "restarted"; character: string };

type Place = { name: string; description: string; position: Position; radius: number };
export type Thing = { id: string; name: string; place?: string; position: Position; activities: Record<string, Activity>; usedBy: string | null };
type Person = { name: string; getPosition: () => Position | null; carrying: string[]; doing: { thing: Thing; activity: string } | null };
type NoticeOptions = { about?: string; turn?: boolean; urgent?: boolean };

const DEFAULT_EMOTES = ["wave", "laugh", "cheer", "dance", "point", "shrug"];

function distance(a: Position, b: Position): number {
  return Math.hypot(a.x - b.x, a.y - b.y, (a.z ?? 0) - (b.z ?? 0));
}

function clip(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit - 3)}...`;
}

const now = () => performance.now() / 1000;
const sleep = (seconds: number) => new Promise<void>((resolve) => setTimeout(resolve, seconds * 1000));

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The point `gap` away from `to`, on the side `from` is on. */
function nextTo(to: Position, from: Position, gap: number): Position {
  const d = distance(to, from);
  if (d <= 0.1) return to;
  const at = (a: number, b: number) => a + ((b - a) / d) * gap;
  return { x: at(to.x, from.x), y: at(to.y, from.y), ...(to.z === undefined ? {} : { z: at(to.z, from.z ?? 0) }) };
}

function activityText(thing: Thing, activity: string): string {
  return thing.activities[activity]?.status ?? activity.replaceAll("_", " ");
}

function oneOf(names: string[]): z.ZodTypeAny {
  return names.length > 0 ? z.enum(names as [string, ...string[]]) : z.string();
}

/** The player object one character serves to the platform. */
function characterTools(character: Character, custom: CharacterAction[]): object {
  const player = {};
  const add = (name: string, description: string, args: ZodRawShape, run: (args: Record<string, string>) => unknown) =>
    bindDynamic(player, name, description, args, (given) => run(given as Record<string, string>));
  const person = z.string();
  add("see", "Read what this character sees right now.", {}, () => character.view());
  add(
    "say",
    "Say one or two short sentences out loud. Set to when you are talking to one person.",
    {
      text: z.string().describe("What you say, in your own voice."),
      to: z.string().describe("Name of the person you are talking to. Empty to talk to everyone near you."),
    },
    ({ text, to }) => character.doSay(text!, to!),
  );
  add("go_to", "Walk to a place. You are told when you arrive.", { place: oneOf([...character.world.places.keys()]) }, ({ place }) =>
    character.doGoTo(place!),
  );
  add("approach", "Walk up to someone you can see, to talk or do something together.", { person }, (args) => character.doApproach(args.person!));
  add(
    "use",
    "Do an activity with a thing listed in things_here. You walk to it first. You are told when you finish.",
    { thing: z.string(), activity: z.string() },
    ({ thing, activity }) => character.doUse(thing!, activity!),
  );
  add(
    "join",
    "Join a player in the shared activity they are doing right now (see what they are doing in people_nearby).",
    { person },
    (args) => character.doJoin(args.person!),
  );
  add(
    "follow",
    "Walk along with someone wherever they go, for a while. Use it when someone asks you to come with them. Any other movement stops it.",
    { person },
    (args) => character.doFollow(args.person!),
  );
  add(
    "invite",
    "Invite a player to do a shared activity with you. You go and start it at once; they can join you there.",
    { person, thing: z.string(), activity: z.string() },
    (args) => character.doInvite(args.person!, args.thing!, args.activity!),
  );
  add(
    "give",
    "Give something you are carrying to someone. If they are not next to you, you walk over first.",
    { item: z.string(), to: z.string() },
    ({ item, to }) => character.doGive(item!, to!),
  );
  add("emote", "Show a feeling with your body.", { emote: oneOf(character.body.emotes ?? DEFAULT_EMOTES) }, ({ emote }) => character.doEmote(emote!));
  add("idle", "Do nothing new for now and carry on as you are.", {}, () => ({ ok: true }));
  for (const action of custom) {
    bindDynamic(player, action.name, action.description, action.args, (args) => action.run(character, args));
  }
  return player;
}

export class Character {
  readonly kind = "resident";
  status: string | null = null;
  carrying: string[];
  needs: Record<string, number> = {};
  turns = 0;
  tokens = 0;
  agent!: AgentHandle;
  /** @internal */ inbox: string[] = [];
  /** @internal */ wake: number | null = now() + 2 + Math.random() * 6;
  /** @internal */ busy = false;
  /** @internal */ greeted = new Map<string, number>();
  /** @internal */ needWarned = new Set<string>();
  /** @internal Turns in a row that failed, and that timed out. */ failures = 0;
  /** @internal */ timeouts = 0;
  /** @internal The session is gone. The next turn opens a new one first. */ needsSession = false;
  /** @internal */ open: () => Promise<void> = async () => undefined;
  /** @internal What it is doing, or walking to. */ doing: { thing: Thing; activity: string; started: boolean } | null = null;
  /** @internal Players it has been told it is doing this with. */ together = new Set<string>();
  private task = 0;
  private following: string | null = null;
  private chat = { count: 0, resetAt: 0 };

  constructor(
    readonly world: World,
    readonly name: string,
    readonly body: Body,
    readonly home: string | undefined,
    carrying: string[],
  ) {
    this.carrying = [...carrying];
  }

  position(): Position {
    return this.body.getPosition();
  }

  place(): string | null {
    return this.world.placeAt(this.position());
  }

  setStatus(status: string | null): void {
    this.status = status;
    this.useBody((body) => body.setStatus?.(status));
    this.world.emit({ type: "status", character: this.name, status });
  }

  /**
   * Tell this character something happened. It goes into its memory and its
   * next view. turn asks for a turn; urgent asks for one now.
   */
  notice(text: string, options: NoticeOptions = {}): void {
    this.inbox.push(text);
    while (this.inbox.length > 12) this.inbox.shift();
    this.agent?.observe(text, options.about);
    if (options.urgent) {
      this.wakeIn(0.2);
    } else if (options.turn) {
      // Nobody is watching a character far from every human, so its
      // follow-up turns (arrived, finished an activity) can wait.
      const world = this.world;
      const far = world.farDelay > 0 && !world.humanNear(this.position(), world.activeRadius);
      this.wakeIn(far ? world.farDelay : 2.5);
    }
  }

  // A game's body may throw. That must not leave the character stuck halfway through an activity.
  private useBody(call: (body: Body) => void): void {
    try {
      call(this.body);
    } catch (error) {
      this.world.warn(`${this.name}: body failed: ${errorText(error)}`);
    }
  }

  /** @internal */
  wakeIn(seconds: number): void {
    const at = now() + seconds;
    if (this.wake === null || at < this.wake) this.wake = at;
  }

  /** How this character feels about someone, from the platform. */
  feelingFor(name: string): { affinity: number; label: string; note?: string } {
    const relationship = this.agent?.relationships()[name.toLowerCase()];
    return relationship
      ? { affinity: relationship.affinity, label: relationship.label, ...(relationship.note ? { note: relationship.note } : {}) }
      : { affinity: 0, label: "stranger" };
  }

  /** @internal Returns true when another character's line should get a reply. */
  mayReplyToCharacter(): boolean {
    if (now() > this.chat.resetAt) {
      this.chat.count = 0;
      this.chat.resetAt = now() + this.world.chatPause;
    }
    this.chat.count += 1;
    return this.chat.count <= this.world.chatReplies;
  }

  /** @internal */
  view(): Record<string, unknown> {
    const world = this.world;
    const here = this.position();
    const place = world.placeAt(here);
    const why = this.inbox.length > 0 ? this.inbox : ["Nothing new has happened. Carry on with your day."];
    this.inbox = [];

    const nearby: Record<string, unknown>[] = [];
    const add = (name: string, who: string, at: Position | null, doing: string | null) => {
      if (!at) return;
      const d = distance(at, here);
      if (d > world.sight) return;
      nearby.push({
        name,
        who,
        steps_away: Math.round(d),
        can_hear_you: d <= world.hearing,
        ...(doing ? { doing } : {}),
        you_feel: this.feelingFor(name).label,
      });
    };
    for (const other of world.characters.values()) {
      if (other !== this) add(other.name, "resident", other.position(), other.status);
    }
    for (const person of world.people.values()) {
      add(person.name, "player", person.getPosition(), person.doing ? `${activityText(person.doing.thing, person.doing.activity)} at the ${person.doing.thing.name}` : null);
    }
    nearby.sort((a, b) => (a.steps_away as number) - (b.steps_away as number));

    const things: Record<string, unknown>[] = [];
    for (const thing of world.things.values()) {
      if (things.length >= 12) break;
      if (!((place && thing.place === place) || distance(thing.position, here) <= 30)) continue;
      const activities = Object.entries(thing.activities)
        .map(([name, activity]) => `${name}: ${activity.description}${activity.needs ? ` (needs ${activity.needs})` : ""}${activity.shared ? " (shared)" : ""}`)
        .sort();
      things.push({
        thing: thing.id,
        activities,
        ...(thing.usedBy && thing.usedBy !== this.name ? { in_use_by: thing.usedBy } : {}),
      });
    }

    const needs = Object.fromEntries(Object.entries(this.needs).map(([need, value]) => [need, Math.floor(value)]));
    return {
      ...(world.clock ? { time: world.clock() } : {}),
      why_you_are_acting_now: why,
      you: {
        at: place ?? "outdoors, between places",
        doing: this.status ?? "nothing in particular",
        ...(Object.keys(needs).length > 0 ? { needs } : {}),
        ...(this.carrying.length > 0 ? { carrying: this.carrying } : {}),
      },
      people_nearby: nearby.slice(0, 8),
      things_here: things,
    };
  }

  // Stop whatever the body is doing so a new movement can start.
  private interrupt(): number {
    this.task += 1;
    this.endDoing();
    this.endFollowing();
    this.body.stop();
    return this.task;
  }

  private endDoing(): void {
    if (this.doing?.thing.usedBy === this.name) this.doing.thing.usedBy = null;
    this.doing = null;
    this.together.clear();
  }

  private endFollowing(): void {
    if (!this.following) return;
    const person = this.following;
    this.following = null;
    this.world.emit({ type: "follow", character: this.name, person, on: false });
  }

  private async move(goal: Position): Promise<boolean> {
    try {
      return await this.body.moveTo(goal);
    } catch (error) {
      this.world.warn(`${this.name}: body failed: ${errorText(error)}`);
      return false;
    }
  }

  private async walk(token: number, goal: Position, status: string): Promise<boolean> {
    this.setStatus(status);
    const reached = await this.move(goal);
    if (this.task !== token) return false;
    this.setStatus(null);
    return reached;
  }

  /** Someone this character can see, and where they are. Throws a reason the model can read. */
  private find(person: string): { name: string; at: Position } {
    const name = this.world.resolve(person);
    const at = name ? this.world.positionOf(name) : null;
    if (!name || !at || name === this.name) throw new Error(`you cannot see anyone called ${person}`);
    if (distance(at, this.position()) > this.world.sight) throw new Error(`${name} is too far away to see`);
    return { name, at };
  }

  // Start walking over to someone.
  private walkOver(at: Position, status: string): Promise<boolean> {
    return this.walk(this.interrupt(), nextTo(at, this.position(), 4), status);
  }

  /** @internal */
  doSay(rawText: string, to: string) {
    let text = clip(String(rawText ?? "").trim(), 240);
    if (!text) throw new Error("say needs some text");
    const world = this.world;
    const target = world.resolve(to);
    const towards = target ? world.positionOf(target) : null;
    const shown = this.body.say(text, towards ?? undefined);
    if (typeof shown === "string" && shown) text = shown;
    const heard = world.speech(this.name, text, target);
    return heard === 0 ? { said: text, note: "Nobody was close enough to hear you." } : { said: text };
  }

  /** @internal */
  doGoTo(placeName: string) {
    const place = this.world.places.get(placeName);
    if (!place) throw new Error(`no such place: ${placeName}`);
    if (this.place() === placeName && !this.status) throw new Error(`you are already at ${placeName}`);
    const token = this.interrupt();
    void this.walk(token, place.position, `walking to ${placeName}`).then((reached) => {
      if (reached) this.notice(`You arrived at ${placeName}.`, { turn: true });
      else if (this.task === token) this.notice(`You could not get to ${placeName}.`, { turn: true });
    });
    return { walking_to: placeName };
  }

  /** @internal */
  doApproach(person: string) {
    const { name, at } = this.find(person);
    if (distance(at, this.position()) <= 7) return { note: `You are already next to ${name}.` };
    void this.walkOver(at, `walking over to ${name}`).then((reached) => {
      if (reached) this.notice(`You walked up to ${name}.`, { turn: true });
    });
    return { walking_to: name };
  }

  /** @internal */
  doUse(thingId: string, activityName: string): Record<string, unknown> {
    const thing = this.world.things.get(thingId);
    if (!thing) throw new Error(`there is no thing called ${thingId}`);
    const activity = thing.activities[activityName];
    if (!activity) {
      throw new Error(`${thingId} has no activity ${activityName}. It has: ${Object.keys(thing.activities).sort().join(", ")}`);
    }
    if (!activity.shared && thing.usedBy && thing.usedBy !== this.name) throw new Error(`${thing.usedBy} is using ${thingId} right now`);
    if (activity.needs && !this.carrying.includes(activity.needs)) throw new Error(`you need ${activity.needs} to do that`);
    const token = this.interrupt();
    const seconds = activity.seconds ?? 5;
    if (!activity.shared) thing.usedBy = this.name;
    this.doing = { thing, activity: activityName, started: false };
    void this.perform(token, thing, activityName, activity, seconds);
    return { started: activityName, takes_seconds: seconds };
  }

  // Walk to a thing, do the activity, and tell the character how it went.
  private async perform(token: number, thing: Thing, activityName: string, activity: Activity, seconds: number): Promise<void> {
    const world = this.world;
    if (distance(thing.position, this.position()) > 6 && !(await this.walk(token, thing.position, `walking to ${thing.name}`))) {
      if (this.task === token) {
        this.endDoing();
        this.notice(`You could not reach ${thing.id}.`, { turn: true });
      }
      return;
    }
    this.useBody((body) => body.face?.(thing.position));
    this.setStatus(activityText(thing, activityName));
    const { emote } = activity;
    if (emote) this.useBody((body) => body.emote?.(emote, seconds));
    if (this.doing) this.doing.started = true;
    world.checkTogether(thing);
    await sleep(seconds);
    if (this.task !== token) return;
    const companions = [...world.people.values()]
      .filter((person) => person.doing?.thing === thing && person.doing.activity === activityName)
      .map((person) => person.name)
      .sort();
    this.endDoing();
    this.setStatus(null);
    const outcome: string[] = [];
    if (activity.needs) {
      const index = this.carrying.indexOf(activity.needs);
      if (index >= 0) this.carrying.splice(index, 1);
    }
    for (const [need, change] of Object.entries(activity.effects ?? {})) {
      const current = this.needs[need];
      if (current === undefined) continue;
      this.needs[need] = Math.min(100, Math.max(0, current + change));
      outcome.push(`${need} is now ${Math.floor(this.needs[need])}`);
    }
    if (activity.gives) {
      this.carrying.push(activity.gives);
      outcome.push(`you now carry ${activity.gives}`);
    }
    try {
      activity.done?.(this, thing);
    } catch (error) {
      world.warn(`${thing.id} ${activityName}: done failed: ${errorText(error)}`);
    }
    const together = activity.shared && companions.length > 0 ? `, together with ${companions.join(" and ")}` : "";
    const summary = outcome.length > 0 ? ` (${outcome.join(", ")})` : "";
    this.notice(`You finished: ${activityName.replaceAll("_", " ")} at ${thing.name}${together}${summary}.`, {
      turn: true,
      ...(companions[0] ? { about: companions[0] } : {}),
    });
  }

  /** @internal */
  doJoin(person: string) {
    const name = this.world.resolve(person);
    const other = name ? this.world.people.get(name) : undefined;
    if (!other) throw new Error(`you cannot see anyone called ${person}`);
    this.find(other.name);
    if (!other.doing) throw new Error(`${other.name} is not doing anything you can join`);
    const { thing, activity } = other.doing;
    if (!thing.activities[activity]?.shared) throw new Error(`${other.name} is doing something only one person can do`);
    return { ...this.doUse(thing.id, activity), with: other.name };
  }

  /** @internal */
  doInvite(person: string, thingId: string, activityName: string) {
    const world = this.world;
    const name = world.resolve(person);
    if (!name || !world.people.has(name)) throw new Error(`you cannot see a player called ${person}`);
    const thing = world.things.get(thingId);
    const activity = thing?.activities[activityName];
    if (!thing || !activity) throw new Error(`there is no activity ${activityName} at ${thingId}`);
    if (!activity.shared) throw new Error(`${activityName} is not something you can do together`);
    const started = this.doUse(thingId, activityName);
    world.emit({
      type: "invite",
      from: this.name,
      to: name,
      thing: thingId,
      activity: activityName,
      ...(thing.place ? { place: thing.place } : {}),
      text: activityText(thing, activityName),
    });
    return { ...started, invited: name };
  }

  /** @internal */
  doFollow(person: string) {
    const { name, at } = this.find(person);
    const token = this.interrupt();
    this.following = name;
    this.setStatus(`walking with ${name}`);
    this.world.emit({ type: "follow", character: this.name, person: name, on: true });
    void this.followAlong(token, name, this.world.placeAt(at));
    return { following: name, for_seconds: this.world.followSeconds };
  }

  private async followAlong(token: number, name: string, lastPlace: string | null): Promise<void> {
    const world = this.world;
    const until = now() + world.followSeconds;
    let settled: string | null = null;
    let settledAt = 0;
    let lost = false;
    while (this.task === token && now() < until) {
      const goal = world.positionOf(name);
      if (!goal) break;
      const here = this.position();
      const gap = distance(goal, here);
      if (gap > world.sight * 1.5) {
        lost = true;
        break;
      }
      if (gap > 7) {
        const target = nextTo(goal, here, 4);
        if (this.body.walkToward && gap < 40) {
          this.useBody((body) => body.walkToward?.(target));
          await sleep(0.4);
        } else if (!(await this.move(target))) {
          await sleep(0.4);
        }
      } else {
        await sleep(0.4);
      }
      if (this.task !== token) return;
      // Tell the follower once they have arrived somewhere together.
      const place = world.placeAt(goal);
      if (!place || place === lastPlace || gap > 12) continue;
      if (settled !== place) {
        settled = place;
        settledAt = now();
      } else if (now() - settledAt > 2) {
        lastPlace = place;
        this.notice(`You and ${name} arrived at ${place} together.`, { about: name, turn: true });
      }
    }
    if (this.task !== token) return;
    this.setStatus(null);
    this.endFollowing();
    this.notice(lost ? `You lost sight of ${name}.` : `You stopped walking with ${name}.`, { about: name, turn: true });
  }

  /** @internal */
  doGive(item: string, to: string) {
    if (!this.carrying.includes(item)) throw new Error(`you are not carrying ${item}`);
    const { name, at } = this.find(to);
    if (distance(at, this.position()) <= 12) {
      this.handOver(item, name);
      return { gave: item, to: name };
    }
    void this.walkOver(at, `taking ${item} to ${name}`).then((reached) => {
      if (!reached) return;
      const text = this.handOver(item, name) ? `You walked over and gave ${item} to ${name}.` : `You walked over but could not give ${item} to ${name}.`;
      this.notice(text, { about: name, turn: true });
    });
    return { walking_to: name, will_give: item };
  }

  private handOver(item: string, name: string): boolean {
    const world = this.world;
    const index = this.carrying.indexOf(item);
    const at = world.positionOf(name);
    if (index < 0 || !at || distance(at, this.position()) > 12) return false;
    this.carrying.splice(index, 1);
    const other = world.characters.get(name);
    if (other) {
      other.carrying.push(item);
      other.notice(`${this.name} gave you ${item}.`, { about: this.name, urgent: true });
    } else {
      world.people.get(name)?.carrying.push(item);
    }
    world.emit({ type: "give", from: this.name, to: name, item });
    return true;
  }

  /** @internal */
  doEmote(name: string) {
    const emotes = this.body.emotes ?? DEFAULT_EMOTES;
    if (!emotes.includes(name)) throw new Error(`no such emote. Choose one of: ${emotes.join(", ")}`);
    this.useBody((body) => body.emote?.(name));
    this.world.emit({ type: "emote", character: this.name, emote: name });
    return { did: name };
  }
}

export class World {
  readonly name: string;
  readonly about: string;
  readonly rules: string;
  readonly clock: (() => string) | undefined;
  readonly hearing: number;
  readonly sight: number;
  readonly idleSeconds: number;
  readonly farSlowdown: number;
  readonly activeRadius: number;
  readonly farDelay: number;
  readonly greetDistance: number;
  readonly turnsPerMinute: number;
  readonly maxActions: number;
  readonly chatReplies: number;
  readonly chatPause: number;
  readonly pauseWhenEmpty: boolean;
  readonly retrySeconds: number;
  readonly followSeconds: number;
  readonly places = new Map<string, Place>();
  readonly things = new Map<string, Thing>();
  readonly characters = new Map<string, Character>();
  readonly people = new Map<string, Person>();
  turnsUsed = 0;
  private readonly needDefs: Record<string, { perMinute: number; start?: number }>;
  private readonly memory: boolean;
  /** @internal */ readonly warn: (message: string) => void;
  private readonly listeners = new Set<(event: WorldEvent) => void>();
  private timer: ReturnType<typeof setInterval> | null = null;
  /** True after pause(), until resume() opens the sessions again. */
  private paused = false;
  private budget = 0;
  private budgetAt = now();
  private lastTick = now();

  constructor(private readonly server: AgentServer, options: WorldOptions) {
    this.name = options.name;
    this.about = options.about ?? "";
    this.rules = options.rules ?? "";
    this.clock = options.clock;
    this.hearing = options.hearing ?? 35;
    this.sight = options.sight ?? 80;
    this.idleSeconds = options.idleSeconds ?? 45;
    this.farSlowdown = options.farSlowdown ?? 3;
    this.activeRadius = options.activeRadius ?? 120;
    this.farDelay = options.farDelay ?? 20;
    this.greetDistance = options.greetDistance ?? 12;
    this.turnsPerMinute = options.turnsPerMinute ?? 30;
    this.maxActions = options.maxActions ?? 3;
    this.chatReplies = options.chatReplies ?? 2;
    this.chatPause = options.chatPause ?? 90;
    this.pauseWhenEmpty = options.pauseWhenEmpty !== false;
    this.retrySeconds = options.retrySeconds ?? 3;
    this.followSeconds = options.followSeconds ?? 120;
    this.needDefs = options.needs ?? {};
    this.memory = options.memory !== false;
    this.warn = options.warn ?? (() => undefined);
  }

  /** Listen for world events. Returns a function that unsubscribes. */
  on(listener: (event: WorldEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** @internal */
  emit(event: WorldEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch (error) {
        this.warn(`world listener failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  addPlace(name: string, place: { description?: string; position: Position; radius?: number }): void {
    if (this.places.has(name)) throw new Error(`place already exists: ${name}`);
    this.places.set(name, { name, description: place.description ?? "", position: place.position, radius: place.radius ?? 22 });
  }

  addThing(id: string, thing: { name?: string; place?: string; position: Position; activities: Record<string, Activity> }): void {
    if (this.things.has(id)) throw new Error(`thing already exists: ${id}`);
    this.things.set(id, {
      id,
      name: thing.name ?? id.replaceAll("_", " "),
      ...(thing.place ? { place: thing.place } : {}),
      position: thing.position,
      activities: thing.activities,
      usedBy: null,
    });
  }

  /** Add a human player. getPosition returns null while they have no body. */
  addPerson(person: { name: string; getPosition: () => Position | null }): void {
    this.people.set(person.name, { name: person.name, getPosition: person.getPosition, carrying: [], doing: null });
  }

  removePerson(name: string): void {
    this.personActivity(name, null);
    this.people.delete(name);
  }

  /**
   * A human player started doing an activity of a thing, or stopped (null).
   * Characters near them notice, and a character doing the same shared
   * activity is told they are doing it together.
   */
  personActivity(name: string, thingId: string | null, activityName = ""): void {
    const person = this.people.get(name);
    if (!person) return;
    const thing = thingId === null ? null : this.things.get(thingId);
    if (thing === undefined) throw new Error(`there is no thing called ${thingId}`);
    if (thing && !thing.activities[activityName]) throw new Error(`${thing.id} has no activity ${activityName}`);
    if (person.doing && person.doing.thing === thing && person.doing.activity === activityName) return;
    for (const character of this.characters.values()) character.together.delete(name);
    person.doing = thing ? { thing, activity: activityName } : null;
    if (!thing) return;
    const at = person.getPosition();
    for (const character of this.characters.values()) {
      const same = character.doing?.thing === thing && character.doing.activity === activityName;
      if (same || !at || distance(character.position(), at) > this.hearing) continue;
      // A free character gets a turn, so it can join in. A busy one sees it in its next view.
      character.notice(`${name} started ${activityText(thing, activityName)} at the ${thing.name}.`, { about: name, turn: !character.status });
    }
    this.checkTogether(thing);
  }

  /** @internal Tell characters who is doing the same shared activity with them. Each pair is told once per activity. */
  checkTogether(thing: Thing): void {
    for (const character of this.characters.values()) {
      const { doing } = character;
      if (!doing?.started || doing.thing !== thing || !thing.activities[doing.activity]?.shared) continue;
      for (const person of this.people.values()) {
        if (person.doing?.thing !== thing || person.doing.activity !== doing.activity || character.together.has(person.name)) continue;
        character.together.add(person.name);
        const text = activityText(thing, doing.activity);
        character.notice(`You and ${person.name} are ${text} together at the ${thing.name}.`, { about: person.name, turn: true });
        this.emit({ type: "together", character: character.name, person: person.name, thing: thing.id, activity: doing.activity });
      }
    }
  }

  placeAt(position: Position): string | null {
    let best: string | null = null;
    let bestDistance = Infinity;
    for (const place of this.places.values()) {
      const d = distance(place.position, position);
      if (d <= place.radius && d < bestDistance) {
        best = place.name;
        bestDistance = d;
      }
    }
    return best;
  }

  positionOf(name: string): Position | null {
    return this.characters.get(name)?.position() ?? this.people.get(name)?.getPosition() ?? null;
  }

  /** Match a name the model wrote to someone in the world, ignoring case. */
  resolve(name: string | undefined): string | undefined {
    if (!name) return undefined;
    const lower = name.trim().toLowerCase();
    for (const known of [...this.characters.keys(), ...this.people.keys()]) {
      if (known.toLowerCase() === lower) return known;
    }
    return undefined;
  }

  /** @internal */
  humanNear(position: Position, range: number): boolean {
    for (const person of this.people.values()) {
      const at = person.getPosition();
      if (at && distance(at, position) <= range) return true;
    }
    return false;
  }

  /** The instructions every character gets about this world. */
  guide(home?: string): string {
    const lines = [
      `You are a character who lives in ${this.name}. ${this.about}`,
      "You are not an assistant. You are a person with your own life, moods, and plans. Stay in character at all times.",
      "",
      "How you act:",
      "- You act only through tools. To speak, call say. Keep a line to one or two short sentences, the way people talk.",
      "- Each turn shows why you are acting now, who is near you, and what you can use where you are.",
      "- You can speak and then act in the same turn, for example say and then go_to. When you agree to do something, do it in that same turn: say yes, then go_to or use.",
      "- go_to, approach and use take time. You are told when they finish. Do not repeat them while they are under way.",
      "- use walks you to the thing by itself. give walks you over to the person by itself.",
      "- Things marked shared can be done with other people at the same time. Doing them together is how friendships grow.",
      "- To do something with someone: invite them (you go and start it, they can join you), join what they are already doing, or follow them to walk along with them.",
      "- When you accept an invitation, say so, then do it in the same turn: use the thing they named, or follow them.",
      "- When you like someone and you are both free, you may invite them to do something you enjoy. Do not invite the same person again if they did not come.",
      "- A chat between neighbours is a few lines, then you both get on with your day. Do not answer a goodbye or a line that needs no answer.",
      "- If someone does not answer you, leave them be and get on with your day. Do not keep talking to a person who stays silent.",
      "- When someone speaks to you, answer them. When nothing needs doing, carry on with your day the way your story says, or call idle.",
      "- Do not repeat yourself. Check your recent events before you speak.",
      "- People you do not know are strangers. Treat people the way you feel about them.",
      "",
      "Places:",
    ];
    for (const place of this.places.values()) {
      lines.push(`- ${place.name}${place.description ? `: ${place.description}` : ""}${home === place.name ? " (your home)" : ""}`);
    }
    if (Object.keys(this.needDefs).length > 0) {
      lines.push("", "Your needs run from 0 (desperate) to 100 (satisfied) and fall over time. Look after them with the things around you.");
    }
    if (this.rules) lines.push("", this.rules);
    return lines.join("\n");
  }

  /** Add a character and start its session. id is the character ID from the web app. */
  async addCharacter(def: {
    id: string;
    name: string;
    body: Body;
    home?: string;
    goal?: string;
    instructions?: string;
    carrying?: string[];
    /** Actions only this game has, added to the standard ones. */
    actions?: CharacterAction[];
  }): Promise<Character> {
    if (this.characters.has(def.name)) throw new Error(`character already exists: ${def.name}`);
    const character = new Character(this, def.name, def.body, def.home, def.carrying ?? []);
    for (const [need, spec] of Object.entries(this.needDefs)) {
      character.needs[need] = spec.start ?? 55 + Math.floor(Math.random() * 36);
    }
    const instructions = [this.guide(def.home), def.instructions].filter(Boolean).join("\n\n");
    const tools = characterTools(character, def.actions ?? []);
    character.open = async () => {
      const agent = await this.server.start(tools, {
        name: def.name,
        playerId: def.id,
        instructions,
        ownInstructions: true,
        memory: this.memory,
        maxActions: this.maxActions,
        subgoals: false,
        ...(def.goal ? { goal: def.goal } : {}),
      });
      character.agent = agent;
      this.listen(character);
    };
    // The name is taken while the session opens.
    this.characters.set(def.name, character);
    try {
      await character.open();
    } catch (error) {
      this.characters.delete(def.name);
      throw error;
    }
    return character;
  }

  private listen(character: Character): void {
    character.agent.on((event) => {
      if (event.type === "relationship") {
        this.emit({
          type: "relationship",
          character: character.name,
          about: this.resolve(event.about) ?? event.about,
          affinity: event.affinity,
          label: event.label,
          change: event.change,
          because: event.because,
        });
      } else if (event.type === "memory") {
        this.emit({ type: "memory", character: character.name, about: event.about, note: event.note });
      } else if (event.type === "action") {
        this.emit({ type: "action", character: character.name, action: event.action, args: event.args });
      }
    });
  }

  /** @internal Carry a spoken line to everyone who can hear it. Returns how many heard it. */
  speech(speaker: string, text: string, to: string | undefined): number {
    const from = this.positionOf(speaker);
    if (!from) return 0;
    const speakerIsCharacter = this.characters.has(speaker);
    let heard = 0;
    for (const person of this.people.values()) {
      const at = person.getPosition();
      if (person.name !== speaker && at && distance(at, from) <= this.hearing) heard += 1;
    }
    // A line with no addressee is taken by the closest resident in talking range.
    let closest: string | undefined;
    if (!to) {
      let closestDistance = 16;
      for (const other of this.characters.values()) {
        const d = distance(other.position(), from);
        if (other.name !== speaker && d < closestDistance) {
          closest = other.name;
          closestDistance = d;
        }
      }
    }
    for (const other of this.characters.values()) {
      if (other.name === speaker || distance(other.position(), from) > this.hearing) continue;
      heard += 1;
      const addressed = to === other.name || (!to && closest === other.name);
      const line = addressed
        ? `${speaker} said to you: "${text}"`
        : to
          ? `${speaker} said to ${to}: "${text}"`
          : `${speaker} said: "${text}"`;
      // Two residents talking stop after a few exchanges, so a chat cannot run forever.
      const turn = addressed && (!speakerIsCharacter || other.mayReplyToCharacter());
      if (addressed && !other.status) other.body.face?.(from);
      // A human gets an answer at once; a neighbour waits a breath.
      other.notice(line, { about: speaker, urgent: turn && !speakerIsCharacter, turn });
    }
    this.emit({ type: "speech", speaker, text, ...(to ? { to } : {}) });
    return heard;
  }

  /** A human player said something. Without to, the closest resident in talking range takes it. */
  say(speaker: string, text: string, to?: string): number {
    const line = clip(text.trim(), 300);
    if (!line || !this.people.has(speaker)) return 0;
    return this.speech(speaker, line, this.resolve(to));
  }

  /** Tell one character something happened, in plain words. */
  tell(characterName: string, text: string, options: NoticeOptions = { turn: true }): void {
    this.characters.get(characterName)?.notice(text, options);
  }

  /** Tell every character within range of a position that something happened. */
  announce(text: string, position?: Position, range?: number): void {
    for (const character of this.characters.values()) {
      if (!position || distance(character.position(), position) <= (range ?? this.sight)) {
        character.notice(text, { turn: true });
      }
    }
  }

  /** A human player hands an item to a character. */
  give(from: string, characterName: string, item: string): boolean {
    const character = this.characters.get(characterName);
    if (!character) return false;
    character.carrying.push(item);
    character.notice(`${from} gave you ${item}.`, { about: from, urgent: true });
    this.emit({ type: "give", from, to: characterName, item });
    return true;
  }

  private spend(): boolean {
    const at = now();
    this.budget = Math.min(this.turnsPerMinute, this.budget + ((at - this.budgetAt) * this.turnsPerMinute) / 60);
    this.budgetAt = at;
    if (this.budget < 1) return false;
    this.budget -= 1;
    return true;
  }

  private idleDelay(character: Character): number {
    const delay = this.idleSeconds * (0.75 + Math.random() * 0.5);
    return this.humanNear(character.position(), this.activeRadius) ? delay : delay * this.farSlowdown;
  }

  private runTurn(character: Character): void {
    character.wake = null;
    character.busy = true;
    void this.playTurn(character).finally(() => {
      character.busy = false;
    });
  }

  private async playTurn(character: Character): Promise<void> {
    if (character.needsSession) {
      if (!(await this.reopen(character))) return;
      this.emit({ type: "restarted", character: character.name });
    }
    this.emit({ type: "thinking", character: character.name, on: true });
    let result: TurnResult | undefined;
    let failure: unknown;
    try {
      result = await character.agent.turn();
    } catch (error) {
      failure = error;
    }
    character.turns += 1;
    this.turnsUsed += 1;
    this.emit({ type: "thinking", character: character.name, on: false });
    if (result) {
      character.failures = 0;
      character.timeouts = 0;
      character.tokens += result.usage.promptTokens + result.usage.completionTokens;
      this.emit({ type: "turn", character: character.name, ok: true, result });
      character.wakeIn(character.inbox.length > 0 ? 1 : this.idleDelay(character));
      return;
    }
    // pause() closed the session under this turn.
    if (this.paused) return;
    const message = errorText(failure);
    this.emit({ type: "turn", character: character.name, ok: false, error: message });
    if (failure instanceof ConnectionLostError) {
      this.warn(`stopped giving turns: ${message}`);
      this.stop();
      return;
    }
    character.timeouts = failure instanceof TurnTimeoutError ? character.timeouts + 1 : 0;
    // A session the platform ended, or one that keeps timing out (an older
    // platform does not say when a session ends), is replaced.
    if (failure instanceof SessionEndedError || character.timeouts >= RESTART_AFTER_TIMEOUTS) {
      this.warn(`${character.name}: starting a new session: ${message}`);
      character.needsSession = true;
      character.wakeIn(1);
      return;
    }
    this.backOff(character, `turn failed: ${message}`);
  }

  // Most failures are a vendor hiccup, so retry soon, and wait longer when they repeat.
  private backOff(character: Character, message: string): void {
    character.failures += 1;
    const wait = Math.min(this.retrySeconds * 3 ** (character.failures - 1), Math.max(this.idleSeconds, this.retrySeconds));
    this.warn(`${character.name} ${message} (${character.failures} in a row), retrying in ${wait.toFixed(1)}s`);
    character.wakeIn(wait);
  }

  /** Open a new session for a character. When that fails, its next turn tries again. */
  private async reopen(character: Character): Promise<boolean> {
    if (this.paused) return false;
    try {
      await character.agent.stop().catch(() => undefined);
      await character.open();
    } catch (error) {
      this.backOff(character, `new session failed: ${errorText(error)}`);
      return false;
    }
    // pause() came while the session was opening.
    if (this.paused) {
      await character.agent.stop().catch(() => undefined);
      return false;
    }
    character.needsSession = false;
    character.failures = 0;
    character.timeouts = 0;
    return true;
  }

  private tick(): void {
    const at = now();
    const dt = at - this.lastTick;
    this.lastTick = at;
    // An empty world spends nothing: no needs falling, no turns.
    if (this.pauseWhenEmpty && this.people.size === 0) return;
    for (const character of this.characters.values()) {
      if (!character.agent) continue;
      // Needs fall over time. A need that gets low is worth a turn.
      for (const [need, spec] of Object.entries(this.needDefs)) {
        const value = Math.max(0, (character.needs[need] ?? 0) - (spec.perMinute * dt) / 60);
        character.needs[need] = value;
        if (value < 25 && !character.needWarned.has(need)) {
          character.needWarned.add(need);
          character.notice(`Your ${need} is getting low (${Math.floor(value)}).`, { turn: true });
        } else if (value > 50) {
          character.needWarned.delete(need);
        }
      }
      // Notice a human who walks up.
      if (this.greetDistance > 0) {
        const here = character.position();
        for (const person of this.people.values()) {
          const where = person.getPosition();
          if (!where || distance(where, here) > this.greetDistance) continue;
          const last = character.greeted.get(person.name);
          character.greeted.set(person.name, at);
          if (last === undefined || at - last > 150) {
            character.notice(`${person.name} walked up to you.`, { about: person.name, turn: true });
          }
        }
      }
      // A character that is walking or busy gets no idle turns, only turns
      // for things that happened.
      if (character.wake !== null && at >= character.wake && !character.busy && (character.needsSession || !character.agent.isBusy())) {
        if (character.status && character.inbox.length === 0) {
          character.wake = at + 5;
        } else if (this.spend()) {
          this.runTurn(character);
        }
      }
    }
  }

  /** Start giving characters turns. Call it once, after adding the characters. */
  start(): void {
    if (this.timer) return;
    this.budget = Math.min(this.turnsPerMinute, 6);
    this.budgetAt = now();
    this.lastTick = now();
    this.timer = setInterval(() => {
      try {
        this.tick();
      } catch (error) {
        this.warn(`world tick failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }, 500);
  }

  /** Stop giving turns. Sessions stay open until pause() or the server closes. */
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * Stop giving turns and close every character session.
   * The characters stay in the world. resume() opens new sessions.
   */
  async pause(): Promise<void> {
    this.stop();
    if (this.paused) return;
    this.paused = true;
    await Promise.all(
      [...this.characters.values()].map(async (character) => {
        character.needsSession = true;
        await character.agent?.stop().catch(() => undefined);
      }),
    );
  }

  /** Start giving turns again. After pause(), each character first gets a new session. */
  async resume(): Promise<void> {
    if (this.paused) {
      this.paused = false;
      await Promise.all(
        [...this.characters.values()].map(async (character) => {
          if (!character.needsSession || character.busy) return;
          character.busy = true;
          await this.reopen(character).finally(() => {
            character.busy = false;
          });
        }),
      );
      if (this.paused) return;
    }
    this.start();
  }
}
