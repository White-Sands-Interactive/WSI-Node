# WSI Agent Player

[![npm version](https://img.shields.io/npm/v/@whitesands/agent-player.svg)](https://www.npmjs.com/package/@whitesands/agent-player)
[![Build Status](https://github.com/White-Sands-Interactive/WSI-Node/actions/workflows/ci.yml/badge.svg)](https://github.com/White-Sands-Interactive/WSI-Node/actions/workflows/ci.yml)

The library starts a remote game agent from a player class. The game calls `start` and `turn`. The SDK publishes that class as tools. The model runs on the platform, so the game process never holds the model key.

The library also provides:

- A player class turned into tools, with optional Zod argument schemas.
- One action per turn, and one retry when that action throws.
- An offline loop for tests, with no socket and no platform key.
- A local SQLite log of what each character has already called.

## Documentation

This page is the guide. Generate the API reference with:

```sh
npm run docs
```

TypeDoc writes HTML to `docs`.

## Installation

You don't need this source code unless you want to modify the SDK. To use the package:

```sh
npm install @whitesands/agent-player
```

### Requirements

Node.js 20 or newer.

Installing the package builds `better-sqlite3`. npm uses a prebuilt binary on current macOS, Linux, and Windows. That module is the action log described below.

Use the same Zod 3 the SDK depends on when you declare argument schemas. Zod 4 objects are not read as schemas.

## Usage

Set the platform key, then start one agent per character. The key belongs to the game. `playerId` is the character id from the Players page, and every `start()` sends it. `turn()` grants that character one chance to act and resolves with what they did.

```sh
export WSI_PLATFORM_KEY=pk_...
```

The SDK connects to `wss://api.whitesandsint.com`. To use another platform, pass `platformUrl` in code. It is not read from the environment.

```ts
import { AgentServer } from "@whitesands/agent-player";

const agents = new AgentServer();
const ada = await agents.start(new Villager(world, "Ada"), {
  playerId: "3f6c2d1e-8b7a-4c5d-9e0f-1a2b3c4d5e6f",
  name: "Ada",
  goal: "Stand on the tree and chop it",
});

const result = await ada.turn();
// { action: "move", args: { dx: 1, dy: 0 }, result, attempts: 1, usage }
```

`new AgentServer({ platformKey })` overrides `WSI_PLATFORM_KEY`.

### The player class

`see()` is required. It returns the JSON the model reads at the start of the turn. Every other public method is an action the model may call. Names that start with `_`, and the constructor, are left off the tool list.

Throw to refuse an action. The platform asks the model once more. A second failure rejects `turn()` with `TurnFailedError`.

```ts
class Villager {
  x = 0;
  y = 0;
  wood = 0;

  see() {
    return { x: this.x, y: this.y, wood: this.wood, tile: world.get(this.x, this.y) };
  }

  move(dx: number, dy: number) {
    const nextX = this.x + dx;
    const nextY = this.y + dy;
    if (!world.inBounds(nextX, nextY)) {
      throw new Error(`Cannot move to ${nextX},${nextY}`);
    }
    this.x = nextX;
    this.y = nextY;
    return { x: this.x, y: this.y };
  }

  chop() {
    if (world.get(this.x, this.y) !== "T") {
      throw new Error(`No tree at ${this.x},${this.y}`);
    }
    this.wood += 1;
    return { wood: this.wood };
  }
}
```

A method with no `static agent` entry is still a tool. Its arguments accept any JSON value.

### Declaring arguments

`static agent` adds the description the model sees and checks arguments with Zod before your method runs. A schema failure counts as a failed action and uses the one retry.

```ts
import { z } from "zod";

class Villager {
  static agent = {
    description: "A villager who gathers wood",
    actions: {
      move: {
        description: "Step by dx and dy. Stay inside the map.",
        args: { dx: z.number().int(), dy: z.number().int() },
      },
      chop: { description: "Chop the tree on your tile" },
    },
  };

  see() {
    return { x: this.x, y: this.y };
  }
}
```

### Tools from data

`bindDynamic` registers one tool when the action is data rather than a method. Call it on the player before `start()`. `see` is allowed, including when the player has no `see()` method. `wait`, an empty name, a name starting with `_`, and a missing callback are rejected. An empty description becomes `Action: <name>`. Registering the same name again replaces that tool, including a reflected method of the same name.

Arguments use the same Zod shape as `static agent`. A schema failure throws before the callback runs and uses the one retry. Extra keys are ignored.

```ts
import { AgentServer, bindDynamic } from "@whitesands/agent-player";
import { z } from "zod";

const scout = { n: 1 };
const playerId = "3f6c2d1e-8b7a-4c5d-9e0f-1a2b3c4d5e6f";
bindDynamic(scout, "see", "", undefined, () => ({ n: scout.n }));
bindDynamic(scout, "add", "Add dx", { dx: z.number().int() }, (args) => {
  scout.n += args.dx as number;
  return { n: scout.n };
});

const agents = new AgentServer();
const agent = await agents.start(scout, { playerId });
```

### Turns

`turn()` does not choose the action. It unblocks that session's `wait`. The platform reads `see()`, calls one action, and reports back.

```ts
const result = await ada.turn({ timeoutMs: 30_000, signal });
```

| Field | Meaning |
| --- | --- |
| `action` | Tool the model called |
| `args` | Arguments it passed |
| `result` | What your method returned |
| `attempts` | `1`, or `2` when the first call failed and the retry succeeded |
| `usage` | `promptTokens` and `completionTokens` for that turn |

The default timeout is 60 seconds. Pass `signal` to abort the wait. `handle.stop()` ends that session. `agents.close()`, also run by `await using`, stops every session on the server. The platform process keeps running.

```ts
await using agents = new AgentServer();
```

### Errors

| Error | When |
| --- | --- |
| `PlatformAuthError` | The platform rejected the key |
| `ProtocolVersionError` | This SDK and the platform disagree on the protocol |
| `TurnFailedError` | The action and the retry both failed. `error.attempts` lists both calls |
| `TurnTimeoutError` | The platform did not finish within `timeoutMs` |
| `SessionEndedError` | The platform ended this session. Start a new one to keep playing the character |
| `ConnectionLostError` | The SDK stopped trying to reconnect |

The SDK reconnects with backoff. A disconnected session can be resumed for 30 seconds. `agents.interrupt()` closes the socket for good. A `start()` that is waiting rejects, a waiting turn keeps waiting, and `agents.close()` is still what stops the sessions.

```ts
import { TurnFailedError } from "@whitesands/agent-player";

try {
  await ada.turn();
} catch (error) {
  if (error instanceof TurnFailedError) {
    console.log(error.attempts);
  }
  throw error;
}
```

### Several characters

One `AgentServer` and one platform key host every character in the game. Each `start()` is its own session and names that character with `playerId`. The id is a UUID, and it stays the same when the character is renamed. A missing id, a value that is not a UUID, or an id from another game is rejected and no session is created.

```ts
const ada = await agents.start(new Villager(world, "Ada"), {
  playerId: "3f6c2d1e-8b7a-4c5d-9e0f-1a2b3c4d5e6f",
  name: "Ada",
  goal: "Chop the tree",
});
const bea = await agents.start(new Villager(world, "Bea"), {
  playerId: "6b1e2a30-0c1d-4e5f-8a9b-0c1d2e3f4a5b",
  name: "Bea",
  goal: "Carry wood home",
});

await ada.turn();
await bea.turn();
```

The game decides whose turn it is by calling `turn()` on that handle.

### Events

`agents.on` hears every session. `handle.on` hears one session. Both return an unsubscribe function.

```ts
const stop = ada.on((event) => {
  if (event.type === "action") console.log(event.action, event.args);
  if (event.type === "retry") console.log(event.action, event.error);
  if (event.type === "turnFailed") console.log(event.error);
});
```

`subgoal` reports each subgoal call the model makes, and `sessionEnded` a session the platform ended on its own.

Connection events are `disconnected`, `reconnected` and `connectionLost`. Those have no `sessionId`. After `connectionLost` the SDK has stopped trying, and every session has ended.

`handle.subgoals()` returns the active subgoals as `{ id, objective, progress }`. `handle.isBusy()` is true while a turn is being played.

### Action history

Every `start()` records that character's calls in one SQLite file, `.wsi/agent-memory.sqlite` in the process's current directory. The directory is created on the first `start()`. Deleting it is safe. The next start creates it again.

The next `see()` view includes `done`, oldest first, with the last 50 calls for that session:

```json
{
  "x": 1,
  "y": 0,
  "done": [
    { "action": "move", "args": { "dx": 1, "dy": 0 }, "ok": true }
  ]
}
```

A refused call is `{ "ok": false, "error": "..." }`. Calls older than the last 50 are folded into one first entry that counts them, `{ "summary": { "move": 12 }, "lastError": "..." }`. A new `start()` has an empty `done` list, and a session's rows are deleted when it ends. Two characters on one server share the file and see only their own rows. The name on each row is the `name` passed to `start()`, or the class name.

```ts
const agents = new AgentServer({
  memoryPath: "saves/agents.sqlite",
});
```

`memoryPath: false` turns the log off. The view then has no `done` field.

### Goal and instructions

`goal` is added to the model prompt for that character. `instructions` on `start()` is appended to the default prompt. `instructions` on `AgentServer` replaces the default prompt for every character on that server.

```ts
await agents.start(ferry, {
  playerId: "3f6c2d1e-8b7a-4c5d-9e0f-1a2b3c4d5e6f",
  name: "Ferryman",
  goal: "Get the wolf, the goat, and the cabbage onto the far bank.",
});
```

### Testing without a platform

`@whitesands/agent-player/testing` runs the same wait, act, and retry loop in memory. The script is the list of tool calls, in order. No key and no socket, and `playerId` is optional.

```ts
import { AgentServer } from "@whitesands/agent-player";
import { createTestPlatform } from "@whitesands/agent-player/testing";

const agents = new AgentServer({
  inline: createTestPlatform([
    { name: "move", arguments: { dx: 1, dy: 0 } },
    { name: "chop", arguments: {} },
  ]),
});
```

An entry that is a list plays several actions in one turn, up to `maxActions`. The subgoal tools (`add_subgoal`, `update_subgoal`, `complete_subgoal`) work in a script too, and are not a move. Pass a `ModelClient` instead of a script to choose actions in code.

### Where each piece runs

| | Game process | Platform |
| --- | --- | --- |
| World and player methods | yes | |
| Tools (`see`, actions, `wait`) | yes | calls them |
| Whose turn it is | `turn()` | |
| Which action to take | | the model |
| Model API key | | yes |

### Logging

Pass a `logger` to print SDK warnings. Omit it and nothing is written.

```ts
const agents = new AgentServer({
  logger: {
    warn: (message) => console.warn(message),
    error: (message) => console.error(message),
  },
});
```

`debug`, `info`, `warn`, and `error` are all optional.

### Protocol

`@whitesands/agent-player/protocol` exports the wire types and `PROTOCOL_VERSION`. Game code uses the main entry and does not import the protocol.

## This repository

| Path | Role |
| --- | --- |
| `src` | The published SDK |
| `packages/speech` | `@whitesands/speech`, speech to text |
| `examples/forest` | Two villagers, reflected methods |
| `examples/courier` | Zod arguments and a goal |
| `examples/ferry` | One passenger chosen each turn |

```sh
npm install
npm test
npm run build
npm run forest
npm run courier
npm run ferry
```

Each example replays a script. Forest and ferry can also call the hosted platform:

```sh
PLATFORM_KEY=pk_... npm run forest -- --remote
```

Releases are recorded in [CHANGELOG.md](CHANGELOG.md).

## World

`World` builds a living world on top of the agent player, so a game does not write a view or actions per character. The game provides the engine: places, things with activities, and a body per character (`getPosition`, `moveTo`, `stop`, `say`). `World` serves each character's tools over MCP (`say`, `go_to`, `approach`, `use`, `join`, `follow`, `invite`, `give`, `emote`, `idle`), carries speech between characters and players, and decides when a character needs a turn. Who each character is comes from its role and story on the platform.

```ts
import { AgentServer, World } from "@whitesands/agent-player";

const world = new World(new AgentServer(), { name: "Sandy Shores", about: "A small beach town." });
world.addPlace("cafe", { description: "Mia's cafe", position: { x: 60, y: 0 } });
world.addThing("espresso_machine", {
  place: "cafe",
  position: { x: 64, y: -4 },
  activities: { make_coffee: { description: "Make a coffee", seconds: 6, gives: "coffee" } },
});
await world.addCharacter({ id: miaCharacterId, name: "Mia", body: miaBody, home: "cafe" });
world.addPerson({ name: "Alex", getPosition: () => alexPosition });
world.on((event) => { /* speech, relationship, status, give, thinking, turn */ });
world.start();
world.say("Alex", "Hi Mia!");
```

An activity with `shared: true` can be done by several people at once. Tell the world what a player is doing with `personActivity`, and a character doing the same activity is told they are doing it together:

```ts
world.personActivity("Alex", "boombox", "dance"); // started
world.personActivity("Alex", null); // stopped
```

Characters can `join` a player, `invite` one, or `follow` someone. The `together`, `invite` and `follow` events report it. `addCharacter` takes `actions` for things only your game has: `{ name, description, args, run(character, args) }`.

A failed turn is tried again after `retrySeconds`, then more slowly. A character whose session ended gets a new one before its next turn, and a `restarted` event is emitted. When the connection is lost for good, `World` stops giving turns.

No character takes a turn while no player is in the world. Set `pauseWhenEmpty: false` to let them carry on alone. `pause()` also closes each character's session, and `resume()` opens new ones:

```ts
await world.pause();
await world.resume();
```

`examples/town` is a complete browser game built this way. Create one character per resident in the web app, then:

```sh
npm run build
WSI_PLATFORM_KEY=pk_... TOWN_CAST_IDS='Mia=<uuid>,Finn=<uuid>,Ruby=<uuid>,Leo=<uuid>,Juno=<uuid>' npm run town
```

Open `http://localhost:8080`. `DEMO=1` turns on the hosted-demo extras: a visitor cap, an optional `TOWN_PASSCODE`, `/health`, and a usage log.

## Speech

Players can talk instead of typing. `speech` turns a recording into text, and `world.say` delivers it to the characters:

```ts
import { speech } from "@whitesands/agent-player/speech";

await speech.start(); // optional: load the model early

const text = await speech.toText(samples, "en");
world.say("Alex", text);
```

`samples` is a `Float32Array` of mono audio at 16 kHz. The language is `"en"`, `"ru"` or `"uk"`, and is not detected. Your game records the player and, if it runs on a server, sends the audio there.

`world.say` keeps the first 300 characters of a line. It returns `0` when nobody heard it, which includes a speaker who is not a player in the world.

The model runs on your machine, in its own thread, and uses about 275 MiB of memory once loaded. If you bundle your server, mark `@whitesands/speech` as external. See its [README](packages/speech/README.md) for the rest.
