import mineflayer, { type Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import { Vec3 } from "vec3";
import { distance, type Body, type Seen, type Vec } from "./body.js";

const { pathfinder, Movements, goals } = pathfinderPkg;

// Two walks (an action and its retry) plus two model calls must fit in one turn (TURN_TIMEOUT_MS in main.ts).
const WALK_TIMEOUT_MS = 20_000;

/**
 * The only blocks the pathfinder may break to get somewhere: leaves and loose natural ground.
 * Lets the bot climb out of a tree or a hole without ever tunnelling through someone's build.
 */
const SOFT = /(_leaves|^dirt|^coarse_dirt|^grass_block|^podzol|^sand|^red_sand|^gravel|^snow|^short_grass|^tall_grass|^fern|^large_fern|^vine|^dead_bush)$/;

export interface MinecraftConnection {
  host: string;
  port: number;
  username: string;
  /** "offline" for servers with online-mode=false, "microsoft" for a real account. */
  auth: "offline" | "microsoft";
  /** Leave undefined to auto-detect the server version. */
  version?: string;
}

/** A real Mineflayer bot on a Java Edition server. */
export class MineflayerBody implements Body {
  private constructor(readonly bot: Bot) {}

  static async connect(options: MinecraftConnection): Promise<MineflayerBody> {
    const bot = mineflayer.createBot({
      host: options.host,
      port: options.port,
      username: options.username,
      auth: options.auth,
      logErrors: false, // reported below in plain words instead
      ...(options.version ? { version: options.version } : {}),
    });
    bot.loadPlugin(pathfinder);

    let joined = false;
    await new Promise<void>((resolve, reject) => {
      const fail = (why: unknown) => {
        if (joined) return;
        const code = (why as { code?: string } | undefined)?.code;
        const where = `${options.host}:${options.port}`;
        const message = why instanceof Error ? why.message : "";
        if (code === "ECONNREFUSED") reject(new Error(`No Minecraft server is listening on ${where}. Start it or set MC_HOST/MC_PORT.`));
        else if (message.includes("Latest supported version is")) {
          reject(new Error(`${message} Install ViaVersion + ViaBackwards on the server and set MC_VERSION to that latest supported version.`));
        } else reject(new Error(`Could not join ${where}: ${why instanceof Error ? why.message : JSON.stringify(why)}`));
      };
      bot.once("spawn", () => {
        joined = true;
        resolve();
      });
      bot.on("error", fail); // "on": a failed connect can emit more than once
      bot.once("kicked", fail);
      bot.once("end", fail);
    });

    bot.on("error", (error) => console.error(`Minecraft error: ${error.message}`));

    const movements = new Movements(bot);
    movements.blocksCantBreak = new Set(bot.registry.blocksArray.filter((b) => !SOFT.test(b.name)).map((b) => b.id));
    bot.pathfinder.setMovements(movements);
    bot.pathfinder.thinkTimeout = 10_000; // forests and hills take longer than the 5 s default to plan
    return new MineflayerBody(bot);
  }

  async refresh(): Promise<void> {}

  get username() {
    return this.bot.username;
  }

  position(): Vec {
    return this.bot.entity.position;
  }

  health() {
    return Math.round(this.bot.health);
  }

  food() {
    return this.bot.food;
  }

  timeOfDay() {
    return this.bot.time.timeOfDay;
  }

  inventory() {
    const counts = new Map<string, number>();
    for (const item of this.bot.inventory.items()) counts.set(item.name, (counts.get(item.name) ?? 0) + item.count);
    return [...counts].map(([name, count]) => ({ name, count }));
  }

  players(): Seen[] {
    const here = this.position();
    return Object.values(this.bot.players)
      .filter((p) => p.username !== this.bot.username && p.entity)
      .map((p) => ({ name: p.username, position: p.entity.position, distance: distance(here, p.entity.position) }))
      .sort((a, b) => a.distance - b.distance);
  }

  mobs(radius: number): Seen[] {
    const here = this.position();
    const skip = new Set(["player", "object", "orb", "global", "other"]);
    return Object.values(this.bot.entities)
      .filter((e) => e !== this.bot.entity && !skip.has(e.type))
      .map((e) => ({ name: e.name ?? e.displayName ?? "unknown", position: e.position, distance: distance(here, e.position) }))
      .filter((e) => e.distance <= radius)
      .sort((a, b) => a.distance - b.distance);
  }

  async findBlocks(pattern: RegExp, maxDistance: number, count: number): Promise<Seen[]> {
    const ids = this.bot.registry.blocksArray.filter((b) => pattern.test(b.name)).map((b) => b.id);
    if (ids.length === 0) return [];
    const here = this.position();
    return this.bot
      .findBlocks({ matching: ids, maxDistance, count })
      .map((pos) => ({
        name: this.bot.blockAt(pos)?.name ?? "unknown",
        position: { x: pos.x, y: pos.y, z: pos.z },
        distance: distance(here, pos),
      }));
  }

  goTo(target: Vec, range: number): Promise<void> {
    return this.walk(new goals.GoalNear(target.x, target.y, target.z, range), target);
  }

  reach(position: Vec): Promise<void> {
    const block = this.bot.blockAt(new Vec3(position.x, position.y, position.z));
    if (block && this.bot.canDigBlock(block)) return Promise.resolve(); // already within arm's reach
    const goal = new goals.GoalLookAtBlock(new Vec3(position.x, position.y, position.z), this.bot.world, { reach: 4 });
    return this.walk(goal, position);
  }

  private async walk(goal: pathfinderPkg.goals.Goal, target: Vec): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.bot.pathfinder.goto(goal),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Gave up walking after ${WALK_TIMEOUT_MS / 1000}s`)), WALK_TIMEOUT_MS);
        }),
      ]);
    } catch (error) {
      // Clear the goal rather than calling pathfinder.stop(): stop() only raises a flag, and when
      // nothing is moving that flag stays up and cancels the next walk.
      this.bot.pathfinder.setGoal(null);
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Could not reach (${target.x}, ${target.y}, ${target.z}): ${message}`);
    } finally {
      clearTimeout(timer);
    }
  }

  async dig(position: Vec): Promise<string> {
    const block = this.bot.blockAt(new Vec3(position.x, position.y, position.z));
    if (!block || block.name === "air") throw new Error(`Nothing to break at (${position.x}, ${position.y}, ${position.z})`);
    if (!this.bot.canDigBlock(block)) throw new Error(`${block.name} is out of reach`);
    await this.bot.dig(block);
    return block.name;
  }

  async collectDrops(radius: number): Promise<void> {
    await sleep(500); // the drop spawns a few ticks after the block breaks, then falls
    const here = this.position();
    const drops = Object.values(this.bot.entities)
      .filter((e) => e.name === "item" && distance(here, e.position) <= radius)
      .sort((a, b) => distance(here, a.position) - distance(here, b.position));
    for (const drop of drops.slice(0, 3)) {
      const at = drop.position.floored();
      await this.goTo({ x: at.x, y: at.y, z: at.z }, 0).catch(() => undefined);
      await sleep(250); // pickup lands a tick or two after we step on it
    }
  }

  async eat(): Promise<string> {
    const foods = this.bot.registry.foodsByName;
    const item = this.bot.inventory.items().find((i) => foods[i.name]);
    if (!item) throw new Error("You have no food. Find or ask for some.");
    await this.bot.equip(item, "hand");
    await this.bot.consume();
    return item.name;
  }

  async lookAt(target: Vec) {
    await this.bot.lookAt(new Vec3(target.x, target.y, target.z), true);
  }

  async toss(item: string, count: number): Promise<number> {
    let left = count;
    for (const stack of this.bot.inventory.items().filter((i) => i.name === item)) {
      const n = Math.min(left, stack.count);
      await this.bot.toss(stack.type, null, n);
      left -= n;
      if (left === 0) break;
    }
    return count - left;
  }

  chat(text: string) {
    this.bot.chat(text);
  }

  onChat(listener: (from: string, text: string) => void) {
    this.bot.on("chat", (from, text) => {
      if (from !== this.bot.username) listener(from, text);
    });
  }

  quit() {
    this.bot.quit();
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
