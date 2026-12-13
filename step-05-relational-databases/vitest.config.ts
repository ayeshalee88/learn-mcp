import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // `config: true` reads cloudflare.config.ts, so the tests run against the same
  // bindings and compatibility date as the deployed Worker.
  plugins: [cloudflareTest({ config: true })],
  test: {
    // `pg` is CommonJS and resolves its own files with `require("./client")`,
    // which workerd's module loader does not follow, so it has to be bundled
    // for the test run. Its Node builtin imports stay external: workerd serves
    // them through Node.js compatibility at run time, and rolldown cannot
    // resolve them while prebundling.
    deps: {
      optimizer: {
        ssr: {
          enabled: true,
          include: ["pg"],
          rolldownOptions: {
            external: [
              "assert",
              "buffer",
              "crypto",
              "dns",
              "events",
              "fs",
              "http",
              "https",
              "net",
              "os",
              "path",
              "stream",
              "string_decoder",
              "tls",
              "url",
              "util",
              "util/types",
              "zlib",
            ],
          },
        },
      },
    },
    // Reset and migrate the Neon test branch once, before the workers start.
    globalSetup: ["./test/global-setup.ts"],
    // Cold-starting workerd and serving 20 concurrent MCP requests can take
    // longer than Vitest's 5 second default on a first run.
    testTimeout: 30_000,
  },
});
