# Minecraft example

An AI player for **Minecraft Java Edition**. It joins your server as a normal player through
[Mineflayer](https://github.com/PrismarineJS/mineflayer), with no client mod and no server plugin.
White Sands decides what it does. Your machine only holds the platform key; the model key stays on the platform.

Each turn the model reads `see()` and calls one action:

| Action | What it does |
| --- | --- |
| `walkTo(x, y, z)` | Path-finds to block coordinates up to 64 blocks away. It may break leaves and loose ground (dirt, sand, gravel) to get through, never anything else |
| `goToPlayer(name)` | Walks next to a nearby player |
| `chopTree()` | Breaks the nearest reachable log within 32 blocks (trunks before canopy) and picks it up |
| `say(text)` | Sends a message in public chat |
| `eat()` | Eats food from the inventory when hungry |

`see()` reports the bot's position, health, food, day or night, inventory, nearby players, mobs and logs,
and the last 10 chat messages.

## Try it offline

Uses an in-memory world and a scripted model. You don't need a server or a key.

```sh
npm install
npm run build
npm run minecraft -- --offline
```

## Run it on your server

1. **Make a player.** Create a character on the Players page of the White Sands dashboard. Copy its player id
   and your game's platform key (`pk_...`).
2. **Let the bot log in.** For a local or test server, set `online-mode=false` in `server.properties` and
   restart it. The bot then joins with any username. On an online-mode server, use `MC_AUTH=microsoft` with a
   Microsoft account that owns Minecraft. Mineflayer prints a device-code link the first time.
3. **Start it.**

   ```sh
   export WSI_PLATFORM_KEY=pk_...
   export WSI_PLAYER_ID=<player id>
   MC_HOST=localhost MC_PORT=25565 npm run minecraft
   ```

4. **Play.** The bot spawns, takes a turn every 8 seconds, and takes one straight away when someone chats.
   Say "hi, can you get me some wood?" and watch it answer and go to a tree. Ctrl+C stops it.

If the bot reports no path from where it spawned, check whether the world spawn is on top of a tree or a cliff.
More than a 4-block drop is too far for it to step down. Move the spawn with `/setworldspawn` while standing on
open ground.

| Variable | Default | Meaning |
| --- | --- | --- |
| `WSI_PLATFORM_KEY` | required | Your game's platform key |
| `WSI_PLAYER_ID` | required | Character id from the Players page |
| `MC_HOST` / `MC_PORT` | `localhost` / `25565` | Server address |
| `MC_USERNAME` | `WhiteSandsBot` | In-game name (or the Microsoft account email with `MC_AUTH=microsoft`) |
| `MC_AUTH` | `offline` | `offline` or `microsoft` |
| `MC_VERSION` | auto-detect | Pin a version such as `1.21.4` if auto-detect fails |
| `MC_BRIDGE` | unset | URL of the bridge mod, e.g. `http://127.0.0.1:25580`. Uses a real client instead of Mineflayer |
| `BOT_GOAL` | gather wood, stay fed, be friendly | Goal sent to the model |
| `TURN_INTERVAL_MS` | `8000` | Time between turns when nobody chats |

## Realms and real clients (bridge mod)

Realms always run the newest Minecraft and can't take plugins, so a Mineflayer bot can't join them. Instead, the
[`fabric-bridge`](fabric-bridge/README.md) mod lets the AI drive a **real Minecraft 26.4 client** signed in to a bot
account. That client can join Realms and online-mode servers like any player. Set `MC_BRIDGE=http://127.0.0.1:25580` and
the example uses the mod instead of Mineflayer. The player class and its actions stay the same.

## Newer Minecraft versions

Mineflayer refuses servers newer than its latest supported version (26.1 as of Mineflayer 4.39.1). To run the bot on a
newer server, such as 26.4, use a Paper (or other plugin-capable) server and install
[ViaVersion](https://modrinth.com/plugin/viaversion) and [ViaBackwards](https://modrinth.com/plugin/viabackwards).
The bot then connects with an older protocol and the plugins translate. Players keep using the newest client.
Auto-detect usually picks the right version through ViaVersion; if it doesn't, set `MC_VERSION=26.1`.
Tested on Paper 26.4 (build 70) with ViaVersion and ViaBackwards 5.13.0.

## Adding actions

Add a public method to `MinecraftPlayer` in `src/player.ts` and describe it in `static agent.actions`.
Arguments are passed **positionally, in the order of the `args` keys**: `args: { x, y, z }` calls `walkTo(x, y, z)`.
Throw an `Error` to refuse an action. The model sees the message and gets one retry. Methods starting with `_` stay
hidden from the model. Anything Mineflayer can do (place blocks, craft, fight, trade) can become an action. Put the
Mineflayer calls in `src/mineflayer-body.ts` and add a matching stub to `src/fake-body.ts` so the offline demo keeps working.

## Files

| File | Role |
| --- | --- |
| `src/player.ts` | The player class the model controls: `see()` and the actions |
| `src/body.ts` | The interface between the player and Minecraft |
| `src/mineflayer-body.ts` | The real bot: Mineflayer and pathfinder |
| `src/fake-body.ts` | The in-memory world for `--offline` |
| `src/mod-body.ts` | A real client, through the bridge mod |
| `fabric-bridge/` | The Fabric mod (Java) |
| `src/main.ts` | Connects to the server and the platform, then runs the turn loop |

Bedrock servers can't use Mineflayer. Use the C# SDK (WSI-Dotnet) with a Bedrock-compatible .NET server instead.
