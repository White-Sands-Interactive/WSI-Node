import { Worker } from "node:worker_threads";
import type { Reply, Request } from "./messages.js";

const LANGUAGES = ["en", "ru", "uk"] as const;

/** English, Russian or Ukrainian. */
export type SpeechLanguage = (typeof LANGUAGES)[number];

/** The speech worker stopped before it could answer. The next call starts a new one. */
export class SpeechClosedError extends Error {
  constructor(message = "Speech was closed", options?: ErrorOptions) {
    super(message, options);
    this.name = "SpeechClosedError";
  }
}

type Waiting = { resolve: (text: string) => void; reject: (error: Error) => void };

/** One worker thread and the calls waiting on it. */
class Session {
  readonly ready: Promise<void>;
  private readonly waiting = new Map<number, Waiting>();
  private nextId = 0;
  private loading = true;
  private ended: SpeechClosedError | undefined;
  private markReady!: () => void;
  private failReady!: (error: Error) => void;

  constructor(
    private readonly worker: Worker,
    private readonly onEnd: () => void,
  ) {
    this.ready = new Promise((resolve, reject) => {
      this.markReady = resolve;
      this.failReady = reject;
    });
    // Callers of toText() get the failure from their own promise.
    this.ready.catch(() => {});
    worker.on("message", (message: Reply) => this.receive(message));
    worker.on("error", (error: Error) =>
      this.end(new SpeechClosedError(`The speech worker stopped: ${error.message}`, { cause: error })),
    );
    worker.on("exit", (code) => this.end(new SpeechClosedError(`The speech worker exited with code ${code}`)));
  }

  toText(samples: Float32Array, language: SpeechLanguage): Promise<string> {
    if (this.ended) return Promise.reject(this.ended);
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.waiting.set(id, { resolve, reject });
      this.hold();
      // Send a copy: the caller keeps its array, and a view into a large buffer doesn't bring the whole buffer.
      const copy = samples.slice();
      this.worker.postMessage({ id, samples: copy, language } satisfies Request, [copy.buffer as ArrayBuffer]);
    });
  }

  async close(): Promise<void> {
    this.end(new SpeechClosedError());
    await this.worker.terminate();
  }

  private receive(message: Reply): void {
    if (message.type === "ready") {
      this.loading = false;
      this.markReady();
    } else {
      const call = this.waiting.get(message.id);
      this.waiting.delete(message.id);
      if (message.type === "text") call?.resolve(message.text);
      else call?.reject(new Error(message.reason));
    }
    this.hold();
  }

  /** Keep the process alive only while there is work to finish. */
  private hold(): void {
    if (this.loading || this.waiting.size > 0) this.worker.ref();
    else this.worker.unref();
  }

  private end(reason: SpeechClosedError): void {
    if (this.ended) return;
    this.ended = reason;
    this.onEnd();
    this.failReady(reason);
    for (const call of this.waiting.values()) call.reject(reason);
    this.waiting.clear();
  }
}

export interface Speech {
  /** Load the model now, so the first toText() is not slower than the rest. Optional. */
  start(): Promise<void>;
  /**
   * What was said in a recording, or "" if nobody spoke. Loads the model first if needed. Calls are answered in order.
   *
   * @param samples Mono audio at 16 kHz, each sample from -1 to 1.
   * @param language The language being spoken. It is not detected.
   */
  toText(samples: Float32Array, language: SpeechLanguage): Promise<string>;
  /** Stop the worker and free the model's memory. Calls still waiting reject with SpeechClosedError. */
  close(): Promise<void>;
}

export class WorkerSpeech implements Speech {
  private session: Session | undefined;

  constructor(private readonly startWorker: () => Worker) {}

  async start(): Promise<void> {
    await this.open().ready;
  }

  async toText(samples: Float32Array, language: SpeechLanguage): Promise<string> {
    if (!(samples instanceof Float32Array)) {
      throw new TypeError("samples must be a Float32Array of mono, 16 kHz audio");
    }
    if (!LANGUAGES.includes(language)) {
      throw new RangeError(`language must be one of ${LANGUAGES.join(", ")}, not ${JSON.stringify(language)}`);
    }
    return this.open().toText(samples, language);
  }

  async close(): Promise<void> {
    await this.session?.close();
  }

  private open(): Session {
    if (this.session) return this.session;
    const session: Session = new Session(this.startWorker(), () => {
      if (this.session === session) this.session = undefined;
    });
    this.session = session;
    return session;
  }
}
