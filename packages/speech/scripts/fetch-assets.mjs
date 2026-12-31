// Downloads the engine and models named in assets.json into assets/, and checks each one's SHA-256.
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { repository, commit, files } = JSON.parse(await readFile(path.join(root, "assets.json"), "utf8"));
const outDir = path.join(root, "assets");
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

await mkdir(outDir, { recursive: true });
await Promise.all(files.map(async (file) => {
  const name = path.basename(file.path);
  const target = path.join(outDir, name);
  const existing = await readFile(target).catch((error) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (existing && sha256(existing) === file.sha256) return;

  const url = `https://raw.githubusercontent.com/${repository}/${commit}/${file.path}`;
  console.log(`downloading ${name}`);
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const actual = sha256(bytes);
  if (actual !== file.sha256) throw new Error(`${name} has SHA-256 ${actual}, expected ${file.sha256}`);
  // Write beside the target first, so an interrupted run never leaves half a file under the real name.
  await writeFile(`${target}.part`, bytes);
  await rename(`${target}.part`, target);
}));
