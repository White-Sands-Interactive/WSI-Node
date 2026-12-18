import type { Body, Seen, Vec } from "./body.js";

interface State {
  username: string;
  position: Vec;
  health: number;
  food: number;
  timeOfDay: number;
  inventory: { name: string; count: number }[];
  players: Seen[];
  mobs: Seen[];
}

/**
 * Drives a real Minecraft client through the White Sands Fabric bridge mod (examples/minecraft/fabric-bridge).
 * The client does the connecting, so this works anywhere that client can join, including Realms.
 * The mod listens on 127.0.0.1 only.
 */
export class ModBody implements Body {
  private state!: State;
  private chatSince = 0;
  private readonly chatListeners: ((from: string, text: string) => void)[] = [];
  private poller: NodeJS.Timeout | undefined;

  private constructor(private readonly url: string) {}

  static async connect(url: string): Promise<ModBody> {
    const body = new ModBody(url.replace(/\/$/, ""));
    try {
      await body.refresh();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Could not reach the White Sands bridge mod at ${url}: ${message}. ` +
          "Start Minecraft with the wsi-bridge mod and join a world, server or Realm first.",
      );
    }
    // Skip chat from before we connected, then poll for new lines.
    const backlog = await body.call<{ id: number }[]>("GET", "/chat?since=0");
    body.chatSince = backlog.at(-1)?.id ?? 0;
    body.poller = setInterval(() => void body.pollChat(), 1000);
    return body;
  }

  get username() {
    return this.state.username;
  }

  async refresh(): Promise<void> {
    this.state = await this.call<State>("GET", "/state");
  }

  position() {
    return this.state.position;
  }
  health() {
    return this.state.health;
  }
  food() {
    return this.state.food;
  }
  timeOfDay() {
    return this.state.timeOfDay;
  }
  inventory() {
    return this.state.inventory;
  }
  players() {
    return this.state.players;
  }
  mobs(radius: number) {
    return this.state.mobs.filter((m) => m.distance <= radius);
  }

  findBlocks(pattern: RegExp, maxDistance: number, count: number): Promise<Seen[]> {
    return this.call("POST", "/find", { pattern: pattern.source, maxDistance, count });
  }

  async goTo(target: Vec, range: number): Promise<void> {
    await this.call("POST", "/goto", { ...target, range });
  }

  async reach(position: Vec): Promise<void> {
    await this.call("POST", "/reach", position);
  }

  async dig(position: Vec): Promise<string> {
    const result = await this.call<{ broke: string }>("POST", "/dig", position);
    return result.broke;
  }

  async collectDrops(radius: number): Promise<void> {
    // Drops from a high log fall for a moment, so look twice: once after they land, once for stragglers.
    for (let round = 0; round < 2; round++) {
      await sleep(round === 0 ? 900 : 400);
      const drops = await this.call<Vec[]>("GET", `/drops?radius=${radius}`);
      if (drops.length === 0) return;
      for (const drop of drops.slice(0, 3)) {
        // Pickup reaches about a block around the player, and drops often rest where we can't stand.
        // Same level as the drop (vertical 0): pickup only reaches half a block up or down.
        await this.call("POST", "/goto", { ...drop, range: 1, vertical: 0 }).catch(() => undefined);
        await sleep(300);
      }
    }
  }

  async eat(): Promise<string> {
    const result = await this.call<{ ate: string }>("POST", "/eat");
    return result.ate;
  }

  // TODO(bridge): add /look and /toss endpoints to the Fabric mod; until then giveItems is refused on the bridge.
  async lookAt(): Promise<void> {}
  async toss(): Promise<number> {
    throw new Error("Giving items isn't supported through the Fabric bridge yet.");
  }

  chat(text: string) {
    void this.call("POST", "/say", { text }).catch((error) => console.error(`say failed: ${error.message}`));
  }

  onChat(listener: (from: string, text: string) => void) {
    this.chatListeners.push(listener);
  }

  quit() {
    clearInterval(this.poller);
  }

  private async pollChat() {
    try {
      const lines = await this.call<{ id: number; from: string; text: string }[]>("GET", `/chat?since=${this.chatSince}`);
      for (const line of lines) {
        this.chatSince = Math.max(this.chatSince, line.id);
        if (line.from === this.state?.username) continue;
        for (const listener of this.chatListeners) listener(line.from, line.text);
      }
    } catch {
      // The client may be between worlds; try again next tick.
    }
  }

  private async call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    const response = await fetch(this.url + path, {
      method,
      ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    });
    const json = (await response.json()) as T & { error?: string };
    if (!response.ok) throw new Error(json.error ?? `${method} ${path} failed with ${response.status}`);
    return json;
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
