import { z } from "zod";
import { distance, rounded, type Body } from "./body.js";

const MAX_WALK = 64;
const LOG_SEARCH = 32;
const CHAT_MEMORY = 10;

const LOG = /(_log|_stem)$/;
/** How long a log we failed to reach is left out of see() and chopTree. */
const BLOCKED_FOR_MS = 3 * 60_000;
const key = (p: { x: number; y: number; z: number }) => `${p.x},${p.y},${p.z}`;
/** Logs higher than this above our feet are canopy: out of reach from the ground. */
const MAX_LOG_HEIGHT = 3;
const isLog = (name: string) => LOG.test(name);

/**
 * The AI-controlled Minecraft player. `see()` is what the model reads each turn;
 * every other public method is an action it may call. Throwing refuses the action
 * and the platform lets the model try once more. Methods starting with `_` are
 * hidden from the model.
 */
export class MinecraftPlayer {
  static agent = {
    description:
      "A friendly villager-bot on a Minecraft server. It gathers wood, keeps itself fed and chats with players.",
    actions: {
      walkTo: {
        description: `Walk to block coordinates x, y, z. Must be within ${MAX_WALK} blocks of you. Take coordinates from the view (position, nearbyPlayers, nearestLogs).`,
        args: {
          x: z.number().int().describe("Block x coordinate"),
          y: z.number().int().describe("Block y coordinate (height); use a y from the view, not a guess"),
          z: z.number().int().describe("Block z coordinate"),
        },
      },
      goToPlayer: {
        description: "Walk next to an online player by name. They must be in nearbyPlayers.",
        args: { name: z.string().min(1).describe("Exact player name as listed in nearbyPlayers") },
      },
      chopTree: {
        description: `Walk to the nearest reachable log within ${LOG_SEARCH} blocks (the first of nearestLogs), break it and pick it up. Logs it fails to reach are skipped for a few minutes, so calling it again tries a different log.`,
      },
      say: {
        description: "Say something in public chat. Keep it short and in character.",
        args: { text: z.string().min(1).max(256).describe("The chat message, one or two short sentences") },
      },
      giveItems: {
        description:
          "Walk to a nearby player and throw them items from your inventory. item is an inventory name (e.g. oak_log) or 'logs' for any wood. count is how many.",
        args: {
          player: z.string().min(1).describe("Exact player name as listed in nearbyPlayers"),
          item: z.string().min(1).describe("Inventory item name such as oak_log, or 'logs' for any wood"),
          count: z.number().int().min(1).max(2304).describe("How many to give; at most what you carry"),
        },
      },
      eat: {
        description: "Eat food from your inventory. Only works when food < 20 and you carry food.",
      },
    },
  };

  private readonly body: Body;
  private readonly chatLog: { from: string; text: string }[] = [];
  /** Messages heard since the bot last spoke. Cleared by say(). */
  private unanswered: { from: string; text: string }[] = [];
  private lastSaid: string | undefined;
  /** Logs we could not reach, by position, with when to try them again. */
  private readonly blockedLogs = new Map<string, number>();

  constructor(body: Body) {
    this.body = body;
    body.onChat((from, text) => this._hear(from, text));
  }

  async see() {
    await this.body.refresh();
    const here = this.body.position();
    const ticks = this.body.timeOfDay();
    return {
      // First in the view so even a small model reads it before anything else: it must be answered this turn.
      ...(this.unanswered.length
        ? { mustDoNow: "Someone is talking to you. Reply with say() this turn before anything else.", unansweredChat: [...this.unanswered] }
        : {}),
      you: this.body.username,
      position: rounded(here),
      health: this.body.health(),
      food: this.body.food(),
      time: ticks < 12500 || ticks > 23500 ? "day" : "night",
      inventory: this.body.inventory(),
      nearbyPlayers: this.body.players().map((p) => ({
        name: p.name,
        position: rounded(p.position),
        distance: Math.round(p.distance),
      })),
      nearbyMobs: this.body.mobs(16).slice(0, 8).map((m) => ({ name: m.name, distance: Math.round(m.distance) })),
      ...(await this._logsView()),
      recentChat: [...this.chatLog],
      ...(this.lastSaid ? { youLastSaid: this.lastSaid } : {}),
      hint: "Do one action per turn. When someone talks to you, answer once with say(), then do what they asked on the next turns: giveItems when asked for items, goToPlayer when asked to come. To get wood, call chopTree directly: it walks to the log itself, so never walkTo a log first. Don't repeat yourself. Eat when food is low.",
    };
  }

  async walkTo(x: number, y: number, z: number) {
    await this.body.refresh();
    const target = { x, y, z };
    const start = this.body.position();
    const far = distance(start, target);
    if (far > MAX_WALK) {
      throw new Error(`(${x}, ${y}, ${z}) is ${Math.round(far)} blocks away; the limit is ${MAX_WALK}`);
    }
    const onLog = (await this.body.findBlocks(LOG, Math.ceil(far) + 2, 64)).some((b) => key(b.position) === key(target));
    if (onLog) {
      throw new Error(`(${x}, ${y}, ${z}) is a log, not a place to stand. Call chopTree instead: it walks to the log and breaks it.`);
    }
    if (far <= 1.5) {
      throw new Error(`You are already at (${x}, ${y}, ${z}). Pick a spot at least a few blocks away.`);
    }
    await this.body.goTo(target, 1);
    await this.body.refresh();
    const moved = distance(start, this.body.position());
    if (moved < 1) throw new Error(`You could not move toward (${x}, ${y}, ${z}); something is in the way. Try a different direction.`);
    return { position: rounded(this.body.position()), moved: Math.round(moved) };
  }

  async goToPlayer(name: string) {
    await this.body.refresh();
    const player = this.body.players().find((p) => p.name.toLowerCase() === name.toLowerCase());
    if (!player) throw new Error(`${name} is not nearby. Nearby: ${this.body.players().map((p) => p.name).join(", ") || "nobody"}`);
    await this.body.goTo(rounded(player.position), 2);
    await this.body.refresh();
    return { reached: player.name, position: rounded(this.body.position()) };
  }

  async chopTree() {
    // Prefer trunk logs near our own level: a log high in the canopy can't be reached from the ground.
    await this.body.refresh();
    const feet = Math.floor(this.body.position().y);
    const log = (await this._reachableLogs(32))
      .map((b) => ({ ...b, cost: b.distance + 4 * Math.max(0, b.position.y - feet - 1) }))
      .sort((a, b) => a.cost - b.cost)[0];
    if (!log) throw new Error(`No reachable logs within ${LOG_SEARCH} blocks. walkTo open ground further away first.`);
    try {
      await this.body.reach(log.position);
    } catch (error) {
      this.blockedLogs.set(key(log.position), Date.now() + BLOCKED_FOR_MS);
      const why = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Couldn't get to the ${log.name} at (${key(log.position)}): ${why}. ` +
          "That log is skipped now, so calling chopTree again tries a different one. If you seem boxed in, walkTo open ground first.",
      );
    }
    const broke = await this.body.dig(log.position);
    await this.body.collectDrops(6).catch(() => undefined);
    await this.body.refresh();
    const logs = this.body.inventory().filter((i) => isLog(i.name)).reduce((n, i) => n + i.count, 0);
    return { broke, at: log.position, logsInInventory: logs };
  }

  say(text: string) {
    if (this.unanswered.length === 0 && this.lastSaid !== undefined) {
      throw new Error(`Nobody has said anything new since you last spoke ("${this.lastSaid}"). Do something else instead of talking again.`);
    }
    this.unanswered = [];
    this.lastSaid = text;
    this.body.chat(text);
    return { said: text };
  }

  async giveItems(player: string, item: string, count: number) {
    await this.body.refresh();
    const target = this.body.players().find((p) => p.name.toLowerCase() === player.toLowerCase());
    if (!target) throw new Error(`${player} is not nearby. Nearby: ${this.body.players().map((p) => p.name).join(", ") || "nobody"}`);
    const wanted = /^(logs?|wood)$/i.test(item) ? (name: string) => isLog(name) : (name: string) => name === item;
    const stacks = this.body.inventory().filter((i) => wanted(i.name));
    if (stacks.length === 0) throw new Error(`You have no ${item}. Inventory: ${this.body.inventory().map((i) => i.name).join(", ") || "empty"}`);
    await this.body.goTo(rounded(target.position), 2);
    await this.body.lookAt({ ...target.position, y: target.position.y + 1.6 });
    let given = 0;
    const gave: Record<string, number> = {};
    for (const s of stacks) {
      if (given >= count) break;
      const n = await this.body.toss(s.name, Math.min(s.count, count - given));
      if (n > 0) gave[s.name] = n;
      given += n;
    }
    return { gaveTo: target.name, items: gave, total: given };
  }

  async eat() {
    await this.body.refresh();
    if (this.body.food() >= 20) throw new Error("You are not hungry (food is 20/20)");
    const ate = await this.body.eat();
    await this.body.refresh();
    return { ate, food: this.body.food() };
  }

  /**
   * Logs near us that we can actually chop: not in the canopy and not recently unreachable. Hidden from the model.
   */
  async _reachableLogs(count: number) {
    const now = Date.now();
    for (const [k, until] of this.blockedLogs) if (until <= now) this.blockedLogs.delete(k);
    const feet = Math.floor(this.body.position().y);
    const found = await this.body.findBlocks(LOG, LOG_SEARCH, 64);
    return found
      .filter((b) => !this.blockedLogs.has(key(b.position)) && b.position.y <= feet + MAX_LOG_HEIGHT)
      .slice(0, count);
  }

  /** What see() says about wood: the nearest choppable logs, or why there are none. Hidden from the model. */
  async _logsView() {
    const logs = await this._reachableLogs(3);
    if (logs.length > 0) {
      return { nearestLogs: logs.map((b) => ({ block: b.name, position: b.position, distance: Math.round(b.distance) })) };
    }
    return { nearestLogs: [], woodNote: `No choppable logs within ${LOG_SEARCH} blocks (only treetops or none). walkTo open ground further away to find more trees.` };
  }

  /** Chat listener, hidden from the model by the leading underscore. */
  _hear(from: string, text: string) {
    this.chatLog.push({ from, text });
    this.unanswered.push({ from, text });
    if (this.unanswered.length > 5) this.unanswered.shift();
    if (this.chatLog.length > CHAT_MEMORY) this.chatLog.shift();
  }
}
