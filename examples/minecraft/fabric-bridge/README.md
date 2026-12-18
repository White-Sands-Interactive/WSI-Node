# White Sands bridge mod (Fabric, Minecraft 26.4)

Lets the White Sands AI player drive a **real Minecraft client**. The client does the connecting, so the AI can play
anywhere that client can go: **Realms**, online-mode servers, and versions Mineflayer doesn't support yet.

```
White Sands platform ⇄ Node example (MC_BRIDGE) ⇄ http://127.0.0.1:25580 ⇄ wsi-bridge mod ⇄ Minecraft client ⇄ Realm / server
```

The mod opens an HTTP port on **127.0.0.1 only**, so other machines can't reach it. Change the port with `WSI_BRIDGE_PORT`.
It moves the player with the normal movement keys, so the server sees ordinary player input. Pathfinding is a small A*:
the bot walks, jumps up one block and drops up to three. It never breaks or places blocks to get somewhere, and it
avoids water and lava.

| Endpoint | What it does |
| --- | --- |
| `GET /state` | Position, health, food, time, inventory, nearby players and mobs |
| `GET /chat?since=N` | Chat lines after id N |
| `POST /find {pattern, maxDistance, count}` | Nearest blocks whose name matches a regex |
| `POST /goto {x, y, z, range, vertical?}` | Walk until within `range` (and `vertical`) blocks |
| `POST /reach {x, y, z}` | Walk to a spot where that block is within arm's reach |
| `POST /dig {x, y, z}` | Break a block in reach |
| `GET /drops?radius=R` | Dropped items nearby |
| `POST /eat` | Eat food from the hotbar |
| `POST /say {text}` | Send a chat message (no commands) |

## Build

Needs Java 25. The Minecraft launcher's own runtime works:

```sh
export JAVA_HOME="$HOME/Library/Application Support/minecraft/runtime/java-runtime-epsilon/mac-os-arm64/java-runtime-epsilon/jre.bundle/Contents/Home"
./gradlew build            # → build/libs/wsi-bridge-0.1.0.jar
```

## Try it without an account

Start the local test server (Paper 26.4 with `online-mode=false`), then:

```sh
./gradlew runClient -Pserver=localhost:25565   # a dev client named BridgeBot joins the server
cd .. && WSI_PLATFORM_KEY=pk_... WSI_PLAYER_ID=<id> MC_BRIDGE=http://127.0.0.1:25580 npm run minecraft
```

## Play on a Realm

You need a **separate Microsoft account that owns Minecraft Java Edition** for the bot. It can't share your account
while you're playing on it.

1. **Invite the bot.** As the Realm owner, open Realms → Configure → Players → Invite, and invite the bot's username.
2. **Give the bot its own Fabric install.** In the Minecraft launcher, add the bot account (top-left account menu →
   Add account). Install Fabric Loader **0.20.1** for **26.4** with the official installer from fabricmc.net. In the
   launcher's Installations tab, give that installation its **own game directory**, so your own mods aren't loaded.
3. **Add the mods.** Put these two jars in that game directory's `mods` folder:
   - Fabric API `0.169.4+26.4` (from Modrinth or CurseForge)
   - `build/libs/wsi-bridge-0.1.0.jar` from this folder
4. **Join.** Launch that installation as the bot account, open Minecraft Realms, accept the invite, and join the Realm.
5. **Start the AI** on the same machine:

   ```sh
   WSI_PLATFORM_KEY=pk_... WSI_PLAYER_ID=<id> MC_BRIDGE=http://127.0.0.1:25580 npm run minecraft
   ```

The bot's game window has to stay open. It keeps playing while the window is in the background, because the mod turns
off "pause on lost focus".

## Limits

- Built and tested for **26.4** only. Each new Minecraft version needs a rebuild, because the mod calls game code directly.
- Item pickup can miss in dense jungle when a drop lands somewhere the bot can't stand.
- Tested on a local Paper 26.4 server with a dev client. It hasn't been tried on a real Realm yet.
