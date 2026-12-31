import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";

export const SAMPLE_RATE = 16_000;
/** WebAssembly memory grows and never shrinks, so a long clip goes in piece by piece. */
const PIECE = SAMPLE_RATE * 10;
const ERROR_BYTES = 512;

/** The part of tinyasr's C API (include/tinyasr.h) used here. Pointers are offsets into `memory`; 0 is NULL. */
type TinyAsr = {
  memory: WebAssembly.Memory;
  tinyasr_alloc(bytes: number): number;
  tinyasr_dealloc(pointer: number, bytes: number): void;
  tinyasr_load(asr: number, asrBytes: number, vad: number, vadBytes: number, error: number, errorBytes: number): number;
  tinyasr_file_new(models: number, language: number, beam: number, error: number, errorBytes: number): number;
  tinyasr_file_push(file: number, samples: number, count: number): void;
  tinyasr_file_finish(file: number): void;
  tinyasr_file_next(file: number): number;
  tinyasr_file_free(file: number): void;
};

/** One loaded recognizer. Every call blocks its thread, which is why it runs in a worker. */
export class Engine {
  private constructor(
    private readonly asr: TinyAsr,
    private readonly models: number,
  ) {}

  /** `assets` is the folder URL, ending in a slash. */
  static async load(assets: URL): Promise<Engine> {
    const unzip = promisify(gunzip);
    const [code, recognizer, vad] = await Promise.all([
      readFile(new URL("tinyasr.wasm", assets)),
      readFile(new URL("en-ru-uk.tzf.gz", assets)).then((bytes) => unzip(bytes)),
      readFile(new URL("silero_vad.onnx.gz", assets)).then((bytes) => unzip(bytes)),
    ]);
    const { instance } = await WebAssembly.instantiate(code, { env: { now: () => performance.now() / 1000 } });
    const asr = instance.exports as unknown as TinyAsr;
    const models = withBytes(asr, recognizer, (recognizerAt) =>
      withBytes(asr, vad, (vadAt) =>
        orThrow(asr, (error) =>
          asr.tinyasr_load(recognizerAt, recognizer.length, vadAt, vad.length, error, ERROR_BYTES),
        ),
      ),
    );
    return new Engine(asr, models);
  }

  toText(samples: Float32Array, language: string): string {
    const { asr } = this;
    const file = withBytes(asr, new TextEncoder().encode(`${language}\0`), (code) =>
      orThrow(asr, (error) => asr.tinyasr_file_new(this.models, code, 0, error, ERROR_BYTES)),
    );
    try {
      const words: string[] = [];
      const drain = () => {
        for (let at = asr.tinyasr_file_next(file); at; at = asr.tinyasr_file_next(file)) {
          for (const word of JSON.parse(readString(asr, at)) as { text: string }[]) words.push(word.text);
        }
      };
      for (let start = 0; start < samples.length; start += PIECE) {
        const piece = samples.subarray(start, start + PIECE);
        const bytes = new Uint8Array(piece.buffer, piece.byteOffset, piece.byteLength);
        withBytes(asr, bytes, (at) => asr.tinyasr_file_push(file, at, piece.length));
        drain();
      }
      asr.tinyasr_file_finish(file);
      drain();
      return words.join(" ").trim();
    } finally {
      asr.tinyasr_file_free(file);
    }
  }
}

/** Copy bytes in for the length of one call. `memory.buffer` is replaced when memory grows, so it is never kept. */
function withBytes<T>(asr: TinyAsr, bytes: Uint8Array, use: (pointer: number) => T): T {
  const pointer = asr.tinyasr_alloc(bytes.length);
  if (!pointer) throw new Error(`The speech engine could not allocate ${bytes.length} bytes`);
  try {
    new Uint8Array(asr.memory.buffer).set(bytes, pointer);
    return use(pointer);
  } finally {
    asr.tinyasr_dealloc(pointer, bytes.length);
  }
}

/** Run a call that returns NULL on failure and leaves the reason in its error buffer. */
function orThrow(asr: TinyAsr, call: (error: number) => number): number {
  return withBytes(asr, new Uint8Array(ERROR_BYTES), (error) => {
    const result = call(error);
    if (!result) throw new Error(readString(asr, error) || "The speech engine failed without a reason");
    return result;
  });
}

function readString(asr: TinyAsr, pointer: number): string {
  const memory = new Uint8Array(asr.memory.buffer);
  return new TextDecoder().decode(memory.subarray(pointer, memory.indexOf(0, pointer)));
}
