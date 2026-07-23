import { resolve } from "node:path";
import { defineConfig } from "vite";

export default defineConfig({
  root: resolve(import.meta.dirname),
  build: {
    outDir: "dist/client",
    emptyOutDir: true
  },
  server: {
    port: 3000,
    proxy: {
      "/api": "http://localhost:3001"
    }
  }
});

