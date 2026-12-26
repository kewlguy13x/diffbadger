import { defineConfig } from "vite";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { notices } from "../release/browser.ts";
import { headCommit } from "../release/commit.ts";

const directory = resolve(import.meta.dirname, "../../dist/portal");
// Live portal development: Vite serves the frontend with hot reload and forwards the
// API to a running DiffBadger service. The Host header is kept so the service's
// same-origin check sees the address the browser used.
const api = process.env.DIFFBADGER_API ?? "http://127.0.0.1:3000";
export default defineConfig({
  build: { outDir: directory, emptyOutDir: true },
  server: {
    host: "127.0.0.1",
    port: Number(process.env.PORTAL_DEV_PORT ?? 5173),
    strictPort: true,
    allowedHosts: (process.env.PORTAL_DEV_HOSTS ?? "")
      .split(",")
      .filter(Boolean),
    proxy: {
      "/api": { target: api, changeOrigin: false },
      "/hooks": { target: api, changeOrigin: false },
      "/healthz": { target: api, changeOrigin: false },
    },
  },
  plugins: [
    {
      name: "browser-notices",
      apply: "build",
      configResolved(config) {
        if (resolve(config.root, config.build.outDir) !== directory)
          throw Error("Use the dedicated portal output directory");
      },
      generateBundle(_, bundle) {
        const ids = Object.values(bundle).flatMap((chunk) =>
          chunk.type === "chunk" ? Object.keys(chunk.modules) : [],
        );
        this.emitFile({
          type: "asset",
          fileName: "notices.txt",
          source: notices(process.cwd(), ids),
        });
      },
      // Beside the portal, not in it: only the server reads this.
      closeBundle() {
        writeFileSync(
          resolve(directory, "../commit.txt"),
          headCommit(process.cwd()),
        );
      },
    },
  ],
});
