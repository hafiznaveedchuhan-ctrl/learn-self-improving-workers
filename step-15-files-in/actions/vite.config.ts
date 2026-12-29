import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

export default defineConfig({
  // The action layer, the portal and the connector share one local D1: who belongs to which company is written once.
  plugins: [cloudflare({ persistState: { path: "../.local-state" } })],
  server: { port: 8791, strictPort: true },
});
