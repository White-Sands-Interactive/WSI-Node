import { readFileSync } from "node:fs";
import { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it } from "vitest";
import { SpeechClosedError, WorkerSpeech, type Speech, type SpeechLanguage } from "./speech.js";

// Worker threads can't load TypeScript, so these tests run the built worker (`npm test` builds it first).
const built = new URL("../dist/worker.js", import.meta.url);
const fixtures = new URL("../test/fixtures/", import.meta.url);

/** Samples of a 16-bit mono WAV file. */
function recording(name: string): Float32Array {
  const wav = readFileSync(new URL(name, fixtures));
  let at = 12;
  while (wav.toString("ascii", at, at + 4) !== "data") at += 8 + wav.readUInt32LE(at + 4);
  const count = wav.readUInt32LE(at + 4) / 2;
  return Float32Array.from({ length: count }, (_, i) => wav.readInt16LE(at + 8 + i * 2) / 32768);
}

const plain = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, "");

function repeat(samples: Float32Array, times: number): Float32Array {
  const out = new Float32Array(samples.length * times);
  for (let i = 0; i < times; i++) out.set(samples, i * samples.length);
  return out;
}

const workers: Worker[] = [];
let speech = create();

function create(file: () => URL = () => built): Speech {
  return new WorkerSpeech(() => {
    const worker = new Worker(file());
    workers.push(worker);
    return worker;
  });
}

afterEach(async () => {
  await speech.close();
  workers.length = 0;
  speech = create();
});

describe("speech.toText", () => {
  it.each<[SpeechLanguage, string]>([
    ["en", "the east african islands are in the indian ocean off the eastern coast of africa"],
    ["ru", "о первых случаях заболевания в этом сезоне было сообщено в июле"],
    ["uk", "про перші випадки хвороби цього сезону було повідомлено наприкінці липня"],
  ])("writes down a %s recording", async (language, said) => {
    const heard = plain(await speech.toText(recording(`${language}.wav`), language)).split(" ");
    const expected = said.split(" ");
    expect(heard).toHaveLength(expected.length);
    // One wrong word is allowed: the model hears "повідомлене" for "повідомлено" in the Ukrainian sentence.
    expect(expected.filter((word, i) => word !== heard[i]).length).toBeLessThanOrEqual(1);
  });

  it("answers silence and an empty clip with an empty string", async () => {
    expect(await speech.toText(new Float32Array(32_000), "en")).toBe("");
    expect(await speech.toText(new Float32Array(0), "en")).toBe("");
  });

  it("hears all of a clip that is fed in several pieces", async () => {
    const clip = repeat(recording("en.wav"), 5);
    expect(clip.length).toBeGreaterThan(20 * 16_000);
    expect(plain(await speech.toText(clip, "en")).match(/indian ocean/g)).toHaveLength(5);
  });

  it("refuses input it can't use without starting a worker", async () => {
    await expect(speech.toText([0, 0] as unknown as Float32Array, "en")).rejects.toThrow(TypeError);
    await expect(speech.toText(new Float32Array(10), "fr" as SpeechLanguage)).rejects.toThrow(/en, ru, uk/);
    expect(workers).toHaveLength(0);
  });

  it("shares one worker between calls made at once", async () => {
    const [en, ru] = await Promise.all([
      speech.toText(recording("en.wav"), "en"),
      speech.toText(recording("ru.wav"), "ru"),
      speech.start(),
    ]);
    expect(en).toMatch(/Indian Ocean/i);
    expect(ru).toMatch(/июле/);
    expect(workers).toHaveLength(1);
  });

  it("leaves the caller's samples alone, also when they are part of a larger buffer", async () => {
    const clip = recording("en.wav");
    const buffer = new Float32Array(clip.length + 2_000);
    buffer.set(clip, 1_000);
    const view = buffer.subarray(1_000, 1_000 + clip.length);
    expect(await speech.toText(view, "en")).toMatch(/Indian Ocean/i);
    expect(view.length).toBe(clip.length);
    expect(view).toEqual(clip);
  });

  it("survives samples that are not numbers", async () => {
    await speech.toText(new Float32Array(16_000).fill(NaN), "en").catch(() => {});
    expect(await speech.toText(recording("en.wav"), "en")).toMatch(/Indian Ocean/i);
  });
});

describe("speech worker", () => {
  it("rejects waiting calls when the worker dies, and starts a new one for the next call", async () => {
    await speech.start();
    const waiting = speech.toText(repeat(recording("en.wav"), 5), "en");
    const rejected = expect(waiting).rejects.toThrow(SpeechClosedError);
    await workers[0]!.terminate();
    await rejected;
    expect(await speech.toText(recording("en.wav"), "en")).toMatch(/Indian Ocean/i);
    expect(workers).toHaveLength(2);
  });

  it("rejects waiting calls on close, and can be used again", async () => {
    const waiting = speech.toText(recording("en.wav"), "en");
    const rejected = expect(waiting).rejects.toThrow(SpeechClosedError);
    await speech.close();
    await rejected;
    expect(await speech.toText(recording("en.wav"), "en")).toMatch(/Indian Ocean/i);
  });

  it("reports a failed load and tries again on the next call", async () => {
    let file = new URL("missing.js", built);
    speech = create(() => file);
    await expect(speech.start()).rejects.toThrow(SpeechClosedError);
    file = built;
    await speech.start();
    expect(await speech.toText(recording("en.wav"), "en")).toMatch(/Indian Ocean/i);
  });

  it("closes when nothing was started", async () => {
    await speech.close();
    expect(workers).toHaveLength(0);
  });
});
