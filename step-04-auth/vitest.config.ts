import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
    }),
  ],
  test: {
    // Cold-starting workerd and serving 20 concurrent MCP requests can take
    // longer than Vitest's 5 second default on a first run.
    testTimeout: 30_000,
  },
});
