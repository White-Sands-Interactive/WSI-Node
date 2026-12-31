import { execSync } from "node:child_process";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const speech = path.join(root, "packages/speech");
const dir = await mkdtemp(path.join(tmpdir(), "wsi-pack-"));

const turn = `
import { AgentServer } from "@whitesands/agent-player";
import { createTestPlatform } from "@whitesands/agent-player/testing";

class Pawn {
  x = 0;
  see() { return { x: this.x }; }
  move(dx) { this.x += dx; return { x: this.x }; }
}

const pawn = new Pawn();
const agents = new AgentServer({
  inline: createTestPlatform([{ name: "move", arguments: { dx: 2 } }]),
});
const agent = await agents.start(pawn, { playerId: "3f6c2d1e-8b7a-4c5d-9e0f-1a2b3c4d5e6f" });
const result = await agent.turn();
if (result.action !== "move" || pawn.x !== 2) {
  throw new Error("packed SDK did not run a turn");
}
await agents.close();
console.log("pack smoke ok");
`;

// The same check for import and require. It never calls close(): an idle worker must let the process end.
const listen = `
const { readFileSync } = await import("node:fs");
const wav = readFileSync(new URL("en.wav", "file://" + process.cwd() + "/"));
const samples = Float32Array.from({ length: (wav.length - wav.indexOf("data") - 8) / 2 }, (_, i) =>
  wav.readInt16LE(wav.indexOf("data") + 8 + i * 2) / 32768);

let started = performance.now();
await speech.start();
const load = performance.now() - started;

let last = performance.now();
let longest = 0;
const tick = () => {
  longest = Math.max(longest, performance.now() - last);
  last = performance.now();
};
const timer = setInterval(tick, 20);
started = performance.now();
const text = await speech.toText(samples, "en");
const took = performance.now() - started;
tick();
clearInterval(timer);

if (!/Indian Ocean/i.test(text)) throw new Error("packed speech heard: " + text);
if (longest > took / 2) throw new Error("transcribing blocked the main thread for " + longest.toFixed(0) + " ms");
console.log(kind + " speech smoke ok: load " + load.toFixed(0) + " ms, " + (samples.length / 16000).toFixed(1) +
  " s of audio in " + took.toFixed(0) + " ms, longest main-thread gap " + longest.toFixed(0) + " ms, process memory " +
  (process.memoryUsage().rss / 1048576).toFixed(0) + " MiB");
`;

const scripts = {
  "turn.mjs": turn,
  "speech.mjs": `import { speech } from "@whitesands/agent-player/speech";\nconst kind = "import";\n${listen}`,
  "speech.cjs": `const { speech } = require("@whitesands/agent-player/speech");\nconst kind = "require";\n(async () => {${listen}})();`,
};

/** Pack into the temporary folder and return the tarball's path. */
function pack(cwd, required = []) {
  const output = execSync(`npm pack --json --silent --pack-destination ${JSON.stringify(dir)}`, { cwd, encoding: "utf8" });
  // A prepack script may print before the JSON.
  const { filename, files, size } = JSON.parse(output.slice(output.search(/^\[/m))).at(-1);
  for (const file of required) {
    if (!files.some((packed) => packed.path === file)) throw new Error(`${filename} is missing ${file}`);
  }
  console.log(`${filename}: ${(size / 1e6).toFixed(1)} MB`);
  return path.join(dir, filename);
}

try {
  // Installed together, because this version of speech may not be on npm yet.
  const tarballs = [
    pack(speech, [
      "assets/tinyasr.wasm",
      "assets/en-ru-uk.tzf.gz",
      "assets/silero_vad.onnx.gz",
      "dist/worker.js",
      "LICENSE",
      "NOTICE",
    ]),
    pack(root),
  ];
  execSync("npm init -y", { cwd: dir, stdio: "ignore" });
  execSync(`npm install --prefer-offline --no-audit --no-fund ${tarballs.map((file) => JSON.stringify(file)).join(" ")}`, { cwd: dir, stdio: "inherit" });
  await copyFile(path.join(speech, "test/fixtures/en.wav"), path.join(dir, "en.wav"));
  for (const [name, code] of Object.entries(scripts)) {
    await writeFile(path.join(dir, name), code);
    execSync(`node ${name}`, { cwd: dir, stdio: "inherit", timeout: 60_000 });
  }
} finally {
  await rm(dir, { recursive: true, force: true });
}
