import { cloudflareTest } from "@cloudflare/vitest-plugin";
import agents from "agents/vite";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      { test: { name: "unit", include: ["test/unit/**/*.test.ts"], environment: "node" } },
      { test: { name: "live", include: ["test/live/**/*.test.ts"], environment: "node", testTimeout: 30_000 } },
      {
        plugins: [agents(), cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" }, remoteBindings: false })],
        test: { name: "workers", include: ["test/workers/**/*.test.ts"], testTimeout: 30_000 }
      },
      {
        plugins: [agents(), cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" }, remoteBindings: process.env.EVAL === "1" })],
        test: { name: "eval", include: ["test/eval/**/*.test.ts"], testTimeout: 90_000 }
      }
    ]
  }
});
