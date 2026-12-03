import { defineConfig } from "tsup";

// ESM + CJS + type declarations. viem stays a peer dependency (never bundled).
export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm", "cjs"],
  dts: true,
  clean: true,
  sourcemap: true,
  target: "es2022",
  external: ["viem"],
});
