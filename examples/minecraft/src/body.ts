/** A block position or entity position in the world. */
export interface Vec {
  x: number;
  y: number;
  z: number;
}

export interface Seen {
  name: string;
  position: Vec;
  distance: number;
}

/**
 * What the AI player needs from Minecraft. `MineflayerBody` drives a real bot on a
 * Java Edition server; `FakeBody` is an in-memory stand-in for the offline demo.
 */
export interface Body {
  readonly username: string;
  /** Re-read the world state the sync getters below return. A no-op for bodies that are always current. */
  refresh(): Promise<void>;
  position(): Vec;
  health(): number;
  food(): number;
  /** Ticks into the day, 0..24000. 0 is sunrise, 13000 is dusk. */
  timeOfDay(): number;
  inventory(): { name: string; count: number }[];
  /** Other online players within render distance. */
  players(): Seen[];
  /** Non-player creatures within `radius` blocks, nearest first. */
  mobs(radius: number): Seen[];
  /** Blocks whose name matches `pattern`, nearest first. */
  findBlocks(pattern: RegExp, maxDistance: number, count: number): Promise<Seen[]>;
  /** Walk until within `range` blocks of `target`. Rejects if no path is found. */
  goTo(target: Vec, range: number): Promise<void>;
  /** Walk to a spot from which the block at `position` is within arm's reach. */
  reach(position: Vec): Promise<void>;
  /** Break the block at `position`. The bot must already be within reach. */
  dig(position: Vec): Promise<string>;
  /** Walk over dropped items within `radius` so they are picked up. */
  collectDrops(radius: number): Promise<void>;
  /** Eat the first food item in the inventory. Returns its name. */
  eat(): Promise<string>;
  /** Turn to face a point (players' eye height is about y + 1.6). */
  lookAt(target: Vec): Promise<void>;
  /** Throw up to `count` items named `item` forward. Returns how many were thrown. */
  toss(item: string, count: number): Promise<number>;
  chat(text: string): void;
  onChat(listener: (from: string, text: string) => void): void;
}

export function distance(a: Vec, b: Vec): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

export function rounded(v: Vec): Vec {
  return { x: Math.floor(v.x), y: Math.floor(v.y), z: Math.floor(v.z) };
}
