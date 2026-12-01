import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// In dev, the API and x402 endpoints live on the node (pnpm node:start).
export default defineConfig({
  plugins: [react()],
  server: { port: 5173, proxy: { "/api": "http://127.0.0.1:8787", "/agents": "http://127.0.0.1:8787" } },
});
