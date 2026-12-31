import { defineConfig } from "tsup";

const shared = { sourcemap: true, target: "es2022", splitting: false, outDir: "dist" } as const;

export default defineConfig([
  {
    ...shared,
    entry: { index: "src/index.ts" },
    format: ["esm", "cjs"],
    dts: { compilerOptions: { composite: false } },
    // Gives the CommonJS build an import.meta.url, which finds the worker.
    shims: true,
  },
  // Both builds start this one file.
  { ...shared, entry: { worker: "src/worker.ts" }, format: ["esm"] },
]);
