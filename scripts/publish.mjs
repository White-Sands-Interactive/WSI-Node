import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

// The SDK depends on the speech package, so speech goes first. A failure stops here, before the SDK is published.
for (const dir of ["packages/speech", "."]) {
  const { name, version } = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));

  let published = "";
  try {
    published = execSync(`npm view ${name} version`, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (error) {
    const detail = `${error.stdout ?? ""}\n${error.stderr ?? ""}`;
    if (!detail.includes("E404") && !detail.includes("404")) {
      throw error;
    }
  }

  if (published === version) {
    console.log(`${name}@${version} is already on npm`);
    continue;
  }

  console.log(`publishing ${name}@${version}`);
  execSync("npm publish --access public", { cwd: dir, stdio: "inherit" });
}
