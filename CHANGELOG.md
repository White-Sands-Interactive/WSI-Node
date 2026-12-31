# Changelog

## 1.5.0

- `@whitesands/agent-player/speech` turns a player's recorded speech into text on your own machine: `await speech.toText(samples, "en")`. It understands English, Russian and Ukrainian. It comes from the new `@whitesands/speech` package, which adds about 37 MB to an install. Nothing is loaded until you use it.

## 1.4.0

- The model's subgoals reach the game: a `subgoal` event, and `handle.subgoals()` for the active ones. The event was dropped before.
- `handle.isBusy()` tells whether a turn is being played. `agents.interrupt()` closes the platform socket without reconnecting, which frees a `start()` that is waiting.
- A `connectionLost` event is emitted when the SDK stops trying to reconnect. Every session on the connection has then ended, and `turn()` throws `ConnectionLostError` at once.
- A login the platform refuses during a reconnect now ends the connection. Turns waiting on it used to wait out their timeout.
- A socket that drops while a session is resuming no longer leaves a wait behind that closes the next, healthy socket 15 seconds later. `disconnected` is emitted once per drop.
- `stop()` and `close()` return at once when the connection is down, instead of waiting 15 seconds for each session.
- `maxActions` outside 1 to 4 is an error, raised before connecting.
- `done` keeps the newest 50 actions and folds older ones into one first entry, `{ "summary": { "move": 12 }, "lastError": "..." }`. A session's rows are deleted when it ends.
- `createTestPlatform` also takes your own `ModelClient`, plays the subgoal tools, and plays several actions in one turn when a script entry is a list. A model that throws fails that turn, not the session. `playerId` is optional with an `inline` platform.
- `createTestPlatform`: a session can sit idle longer than 60 s between `turn()` calls. The session loop's `wait` no longer gets the MCP SDK's 60 s request timeout, which ended the loop and made every later `turn()` time out. Action tools keep the default timeout. Offline now matches the live platform, whose `wait` has no timeout.
- When the platform ends a session on its own (an unrequested `session_stopped`), the turn in flight and every later `turn()` reject with the new `SessionEndedError` instead of timing out, and a `sessionEnded` event is emitted.
- `World` starts a new session for a character whose session ended, or whose last 3 turns timed out (for platforms that do not send `session_stopped`). It emits a `restarted` event, and tries again when the new session is refused.
- `World` has shared activities: `personActivity`, the `join`, `invite` and `follow` actions, and `together`, `invite` and `follow` events. `give` walks over by itself.
- `World` takes no turns while no player is in it. Set `pauseWhenEmpty: false` for the old behavior.
- `World` retries a failed turn after `retrySeconds` (3), then three times slower each time. It used to wait at least 20 seconds.
- `World` characters can have their own `actions`, activities can have a `done` callback, and `go_to` and `emote` list the valid choices.
- After a reconnect, a session the platform no longer has (it restarted, or the resume grace ran out) ends with `SessionEndedError` instead of looping on reconnects. A socket that was already replaced no longer starts another reconnect.
- `World.pause()` stops turns and closes every character session. `resume()` opens new sessions and starts turns again.
- `examples/town`: character ids come from `TOWN_CAST_IDS=Mia=<uuid>,...`. Looks and starting places are in `cast.json`. `DEMO=1` turns on the visitor cap, passcode, `/health`, and the usage log.
- `usage.model` on a turn result names the model that answered, when the platform sends it.

## 1.3.0

- `start()` takes `memory`, `maxActions`, `subgoals` and `ownInstructions`.
- With `memory: true` the platform keeps the character's memory and relationships. `handle.observe(text, about)` adds an event without a turn, `handle.relationships()` reads how it feels about people, and `memory` and `relationship` events are emitted.
- `TurnResult.steps` lists every action when a turn played more than one.
- `World`: describe places, things and characters once; it builds each character's view and standard actions, carries speech, and decides when a character gets a turn. Port of `WSI.World` from the Luau SDK.
- `examples/town`: Sandy Shores as a browser game on `World`.
- A refused `start_session` now rejects `start()` with the platform's reason instead of timing out.
- A reconnect that fails part-way can no longer end the process with an unhandled "Timed out waiting for session resume".

## 1.2.0

### Minor Changes

- Register a tool from a name, description, Zod schema, and callback with `bindDynamic`.
- `start()` requires `playerId`, the character UUID from the web app. One platform key serves the game, and each session names the character to play.

## 1.1.0

### Minor Changes

- The SDK connects to `wss://api.whitesandsint.com`. The platform URL is no longer read from the environment.

## 1.0.0

### Major Changes

- Remember each character's actions in a local SQLite file and include them on the next view.

## 0.2.0

### Minor Changes

- 46faef6: Publish the agent player SDK: typed actions, turn results, reconnect, and an offline testing entry.

First release published to npm.

- `AgentServer` reads `WSI_PLATFORM_KEY` and `WSI_PLATFORM_URL`.
- Player classes can declare zod argument schemas and descriptions.
- `turn()` returns the action, arguments, result, attempt count, and token usage.
- Typed errors, event listeners, turn timeouts, and `await using`.
- Reconnect with session resume, heartbeat, and a protocol version handshake.
- `@whitesands/agent-player/testing` runs the production loop offline.
