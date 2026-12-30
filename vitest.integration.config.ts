import { defineConfig } from "vitest/config";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

const sandbox = resolve(tmpdir(), `prestron-vitest-int-${String(process.pid)}`);

export default defineConfig({
  test: {
    include: ["tests/integration/**/*.test.ts"],
    exclude: ["node_modules/**", "dist/**"],
    environment: "node",
    // Integration tests are slower — give them more time
    testTimeout: 120_000,
    hookTimeout: 30_000,
    globals: false,
    // Keep the user's real config.toml and folder memory out of tests.
    env: {
      PRESTRON_CONFIG: resolve(sandbox, "config.toml"),
      PRESTRON_FOLDER_MEMORY: resolve(sandbox, "folders.json"),
    },
    // Run integration tests sequentially to avoid FFmpeg resource contention
    pool: "forks",
    poolOptions: {
      forks: {
        singleFork: true,
      },
    },
  },
});
