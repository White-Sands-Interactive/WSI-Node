import { parentPort } from "node:worker_threads";
import { Engine } from "./engine.js";
import type { Reply, Request } from "./messages.js";

const port = parentPort!;
const reply = (message: Reply) => port.postMessage(message);

// A failure to load, or a WebAssembly trap, is left uncaught on purpose: it ends this worker, and the next call from
// the game starts a fresh one. After a trap the engine's memory can't be trusted.
const engine = await Engine.load(new URL("../assets/", import.meta.url));

port.on("message", ({ id, samples, language }: Request) => {
  try {
    reply({ type: "text", id, text: engine.toText(samples, language) });
  } catch (error) {
    if (error instanceof WebAssembly.RuntimeError) throw error;
    reply({ type: "failed", id, reason: error instanceof Error ? error.message : String(error) });
  }
});
reply({ type: "ready" });
