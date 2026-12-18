import { distance, type Body, type Seen, type Vec } from "./body.js";

/**
 * A tiny in-memory Minecraft for the offline demo: no server, no network.
 * Walking teleports, digging removes the block and adds it to the inventory.
 */
export class FakeBody implements Body {
  readonly username = "Ada";
  pos: Vec = { x: 0, y: 64, z: 0 };
  hunger = 14;
  readonly said: string[] = [];
  readonly items = new Map<string, number>([["bread", 2]]);
  readonly blocks = new Map<string, string>([
    ["6,64,3", "oak_log"],
    ["6,65,3", "oak_log"],
    ["-12,64,9", "birch_log"],
  ]);
  readonly others: { name: string; position: Vec }[] = [{ name: "Steve", position: { x: 4, y: 64, z: -5 } }];
  private chatListeners: ((from: string, text: string) => void)[] = [];

  async refresh() {}
  position() {
    return { ...this.pos };
  }
  health() {
    return 20;
  }
  food() {
    return this.hunger;
  }
  timeOfDay() {
    return 6000;
  }
  inventory() {
    return [...this.items].map(([name, count]) => ({ name, count }));
  }
  players(): Seen[] {
    return this.others.map((p) => ({ ...p, distance: distance(this.pos, p.position) }));
  }
  mobs(): Seen[] {
    return [{ name: "cow", position: { x: 2, y: 64, z: 2 }, distance: distance(this.pos, { x: 2, y: 64, z: 2 }) }];
  }
  async findBlocks(pattern: RegExp, maxDistance: number, count: number): Promise<Seen[]> {
    return [...this.blocks]
      .filter(([, name]) => pattern.test(name))
      .map(([key, name]) => {
        const [x, y, z] = key.split(",").map(Number) as [number, number, number];
        return { name, position: { x, y, z }, distance: distance(this.pos, { x, y, z }) };
      })
      .filter((b) => b.distance <= maxDistance)
      .sort((a, b) => a.distance - b.distance)
      .slice(0, count);
  }
  async goTo(target: Vec, range: number) {
    // Stop `range` blocks short along x, like the pathfinder's GoalNear.
    this.pos = { x: target.x - Math.min(range, 1), y: target.y, z: target.z };
  }
  async reach(position: Vec) {
    await this.goTo(position, 2);
  }
  async dig(position: Vec) {
    const key = `${position.x},${position.y},${position.z}`;
    const name = this.blocks.get(key);
    if (!name) throw new Error(`Nothing to break at ${key}`);
    if (distance(this.pos, position) > 4.5) throw new Error(`${name} is out of reach`);
    this.blocks.delete(key);
    this.items.set(name, (this.items.get(name) ?? 0) + 1);
    return name;
  }
  async collectDrops() {}
  async eat() {
    const bread = this.items.get("bread") ?? 0;
    if (bread === 0) throw new Error("You have no food. Find or ask for some.");
    this.items.set("bread", bread - 1);
    this.hunger = Math.min(20, this.hunger + 5);
    return "bread";
  }
  async lookAt() {}
  async toss(item: string, count: number) {
    const have = this.items.get(item) ?? 0;
    const n = Math.min(have, count);
    this.items.set(item, have - n);
    return n;
  }
  chat(text: string) {
    this.said.push(text);
  }
  onChat(listener: (from: string, text: string) => void) {
    this.chatListeners.push(listener);
  }
  /** Simulate another player typing in chat. */
  hearFrom(from: string, text: string) {
    for (const listener of this.chatListeners) listener(from, text);
  }
}
