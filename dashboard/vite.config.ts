import { resolve } from "node:path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Three pages: the landing page (index.html), the live clearing floor (app.html) and the docs (docs.html).
// In dev, the API and x402 endpoints live on the node (pnpm node:start).
export default defineConfig({
  plugins: [react()],
  build: {
    rollupOptions: {
      input: {
        index: resolve(__dirname, "index.html"),
        app: resolve(__dirname, "app.html"),
        docs: resolve(__dirname, "docs.html"),
      },
    },
  },
  server: { port: 5173, proxy: { "/api": "http://127.0.0.1:8787", "/agents": "http://127.0.0.1:8787" } },
});
