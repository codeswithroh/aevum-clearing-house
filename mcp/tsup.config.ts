import { defineConfig } from "tsup";

// One ESM file with a shebang. Dependencies (including @codeswithroh/ach-sdk) are installed, not bundled.
export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm"],
  clean: true,
  target: "node20",
  platform: "node",
});
