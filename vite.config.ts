import { cloudflare } from "@cloudflare/vite-plugin";
import agents from "agents/vite";
import { defineConfig } from "vite";

// Workers AI always runs remotely. OFFLINE=1 starts without a Cloudflare login:
// everything except the model works.
export default defineConfig({
  plugins: [agents(), cloudflare({ remoteBindings: process.env.OFFLINE !== "1" })]
});
