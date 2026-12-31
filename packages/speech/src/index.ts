import { Worker } from "node:worker_threads";
import { WorkerSpeech, type Speech } from "./speech.js";

export { SpeechClosedError } from "./speech.js";
export type { Speech, SpeechLanguage } from "./speech.js";

/** Turns recorded speech into text on this machine. One model is shared by the whole process. */
export const speech: Speech = new WorkerSpeech(() => new Worker(new URL("./worker.js", import.meta.url)));
