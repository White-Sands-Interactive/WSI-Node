import { AgentServer, TurnFailedError, TurnTimeoutError, type TurnResult } from "@whitesands/agent-player";
import { createTestPlatform } from "@whitesands/agent-player/testing";
import { FakeBody } from "./fake-body.js";
import { MineflayerBody } from "./mineflayer-body.js";
import { ModBody } from "./mod-body.js";
import { MinecraftPlayer } from "./player.js";

/**
 * Minecraft (Java Edition) AI player.
 *
 * Offline demo, no server and no key:   npm run minecraft -- --offline
 * Live on a server (Mineflayer bot):
 *   WSI_PLATFORM_KEY=pk_... WSI_PLAYER_ID=<uuid> MC_HOST=localhost npm run minecraft
 * Live through a real client running the wsi-bridge mod (servers, Realms, any version the mod supports):
 *   WSI_PLATFORM_KEY=pk_... WSI_PLAYER_ID=<uuid> MC_BRIDGE=http://127.0.0.1:25580 npm run minecraft
 */
async function main(): Promise<void> {
  if (process.argv.includes("--offline")) return offline();
  return live();
}

async function live(): Promise<void> {
  const playerId = required("WSI_PLAYER_ID");
  required("WSI_PLATFORM_KEY");
  const interval = Number(process.env.TURN_INTERVAL_MS ?? 8000);
  const body = await connectBody();
  console.log(`Playing as ${body.username} at ${fmt(body.position())}`);

  // Take a turn every `interval` ms, or straight away when someone chats.
  const waker = new Waker();
  const player = new MinecraftPlayer(body);
  body.onChat((from, text) => {
    console.log(`<${from}> ${text}`);
    waker.wake();
  });

  const agents = new AgentServer();
  const agent = await agents.start(player, {
    playerId,
    name: body.username,
    goal: process.env.BOT_GOAL ?? "Gather wood, stay fed, and be friendly to players who talk to you",
  });
  console.log("Connected to White Sands. Ctrl+C to stop.");

  let running = true;
  const stop = new Promise<void>((resolve) => {
    const quit = () => {
      running = false;
      waker.wake();
      resolve();
    };
    process.once("SIGINT", quit);
    process.once("SIGTERM", quit);
    if (body instanceof MineflayerBody) {
      body.bot.once("end", (reason) => {
        console.log(`Disconnected from Minecraft: ${reason}`);
        quit();
      });
    }
  });

  while (running) {
    try {
      log(await agent.turn({ timeoutMs: 90_000 }));
    } catch (error) {
      if (error instanceof TurnFailedError) console.log("Turn refused twice:", error.attempts.map((a) => `${a.action}: ${a.error}`));
      else if (error instanceof TurnTimeoutError) console.log("Turn timed out");
      else throw error;
    }
    if (running) await waker.sleep(interval);
  }

  await stop;
  await agent.stop();
  await agents.close();
  body.quit();
}

async function connectBody(): Promise<MineflayerBody | ModBody> {
  if (process.env.MC_BRIDGE) {
    console.log(`Connecting to the bridge mod at ${process.env.MC_BRIDGE} ...`);
    return ModBody.connect(process.env.MC_BRIDGE);
  }
  console.log(`Joining ${process.env.MC_HOST ?? "localhost"}:${process.env.MC_PORT ?? 25565} ...`);
  return MineflayerBody.connect({
    host: process.env.MC_HOST ?? "localhost",
    port: Number(process.env.MC_PORT ?? 25565),
    username: process.env.MC_USERNAME ?? "WhiteSandsBot",
    auth: process.env.MC_AUTH === "microsoft" ? "microsoft" : "offline",
    ...(process.env.MC_VERSION ? { version: process.env.MC_VERSION } : {}),
  });
}

async function offline(): Promise<void> {
  const body = new FakeBody();
  const player = new MinecraftPlayer(body);
  body.hearFrom("Steve", "hi Ada! can you get me some wood?");

  const agents = new AgentServer({
    inline: createTestPlatform([
      { name: "say", arguments: { text: "Hi Steve! On it." } },
      { name: "chopTree", arguments: {} },
      { name: "eat", arguments: {} },
      { name: "goToPlayer", arguments: { name: "Steve" } },
    ]),
  });
  const agent = await agents.start(player, {
    playerId: "3f6c2d1e-8b7a-4c5d-9e0f-1a2b3c4d5e6f",
    name: body.username,
    goal: "Bring Steve some wood",
  });

  console.log("Ada sees:", JSON.stringify(player.see(), null, 2));
  const turns: TurnResult[] = [];
  for (let i = 0; i < 4; i++) {
    const result = await agent.turn();
    turns.push(result);
    log(result);
  }
  await agent.stop();
  await agents.close();

  const expect = (ok: boolean, what: string) => {
    if (!ok) throw new Error(`Offline demo failed: ${what}`);
  };
  expect(turns.map((t) => t.action).join() === "say,chopTree,eat,goToPlayer", "actions ran in order");
  expect(body.said[0] === "Hi Steve! On it.", "chat was sent");
  expect(body.items.get("oak_log") === 1 && !body.blocks.has("6,64,3"), "a log was chopped and picked up");
  expect(body.hunger === 19 && body.items.get("bread") === 1, "bread was eaten");
  expect(Math.abs(body.pos.x - 4) <= 2 && body.pos.z === -5, "Ada walked to Steve");
  console.log("\nOK — Ada answered chat, chopped a log, ate, and walked to Steve.");
}

function log(result: TurnResult) {
  const retry = result.attempts > 1 ? " (after a retry)" : "";
  console.log(`-> ${result.action}(${JSON.stringify(result.args)}) = ${JSON.stringify(result.result)}${retry}`);
}

function fmt(v: { x: number; y: number; z: number }) {
  return `(${Math.floor(v.x)}, ${Math.floor(v.y)}, ${Math.floor(v.z)})`;
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required (or run with --offline)`);
  return value;
}

/** Sleep that a chat message can cut short. */
class Waker {
  private resolve: (() => void) | undefined;
  private pending = false;

  wake() {
    if (this.resolve) this.resolve();
    else this.pending = true;
  }

  sleep(ms: number): Promise<void> {
    if (this.pending) {
      this.pending = false;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.resolve = undefined;
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.resolve = done;
    });
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? `Error: ${error.message}` : error);
  process.exit(1);
});
