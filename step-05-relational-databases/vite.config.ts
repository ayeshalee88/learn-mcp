import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [cloudflare()],
  resolve: {
    // Better Auth imports `zod` and the MCP SDK imports `zod/v4`. They are the
    // same code in Zod 4, but two entry points, and the SDK's schemas can run
    // before Zod's own module body, which fails at startup with
    // "ZodLazy is not a constructor". Pointing both specifiers at one entry
    // gives the bundle a single copy with a single initialization order.
    alias: [{ find: "zod/v4", replacement: "zod" }],
  },
});
