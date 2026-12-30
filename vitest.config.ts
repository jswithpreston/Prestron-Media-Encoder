import { defineConfig, type Plugin } from "vitest/config";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";

const __dirname = fileURLToPath(new URL(".", import.meta.url));

/**
 * Vite plugin that handles node:sqlite (and any other node: built-ins not in
 * the legacy builtinModules list) by:
 *   1. Resolving bare "sqlite" → virtual module ID "\0node:sqlite"
 *   2. Loading that virtual ID by re-exporting from "node:sqlite" at runtime
 *
 * This is needed because node:sqlite was added in Node 22.5 and is not in
 * Node's legacy builtinModules array, so Vite 5 doesn't know to treat it
 * as an external built-in.
 */
function nodeNewBuiltinsPlugin(): Plugin {
  // Built-ins not in the legacy list that we need to proxy
  const NEW_BUILTINS = ["sqlite"];

  return {
    name: "node-new-builtins",
    resolveId(id) {
      // "node:sqlite" or bare "sqlite" both get resolved to our virtual id
      const bare = id.startsWith("node:") ? id.slice(5) : id;
      if (NEW_BUILTINS.includes(bare)) {
        return `\0node-builtin:${bare}`;
      }
      return undefined;
    },
    load(id) {
      if (id.startsWith("\0node-builtin:")) {
        const bare = id.slice("\0node-builtin:".length);
        // Emit a CJS module that re-exports the node: built-in at runtime
        // Using createRequire so this works in both CJS and ESM contexts
        return [
          `import { createRequire } from 'node:module';`,
          `const _require = createRequire(import.meta.url);`,
          `const _mod = _require('node:${bare}');`,
          `export default _mod;`,
          `export const { ${getExports(bare)} } = _mod;`,
        ].join("\n");
      }
      return undefined;
    },
  };
}

function getExports(moduleName: string): string {
  if (moduleName === "sqlite") {
    return "DatabaseSync, StatementSync, Session, backup, constants";
  }
  return "default";
}

export default defineConfig({
  plugins: [nodeNewBuiltinsPlugin()],
  test: {
    include: ["tests/unit/**/*.test.{ts,tsx}"],
    exclude: ["node_modules/**", "dist/**"],
    environment: "node",
    pool: "forks",
    // Keep the user's real config.toml and folder memory out of unit tests.
    env: {
      PRESTRON_CONFIG: resolve(tmpdir(), `prestron-vitest-${String(process.pid)}`, "config.toml"),
      PRESTRON_FOLDER_MEMORY: resolve(
        tmpdir(),
        `prestron-vitest-${String(process.pid)}`,
        "folders.json",
      ),
    },
    coverage: {
      provider: "v8",
      include: ["src/core/**", "src/cli/**", "src/ui/**", "src/platform/**", "src/bin/**"],
      exclude: ["src/core/index.ts", "src/**/*.d.ts"],
      thresholds: {
        // Measured floor across core + cli + ui + platform + bin (88.9% lines,
        // 92.7% functions, 84.5% branches at the time of writing).
        lines: 85,
        functions: 88,
        branches: 80,
        statements: 85,
        // Original targets stay enforced for the core library.
        "src/core/**": {
          lines: 85,
          functions: 85,
          branches: 75,
          statements: 85,
        },
        // Reached 90.2% lines / 93.5% functions / 84.4% branches (MASTER_PLAN 4.6);
        // floors sit ~3 points below. The real-ffmpeg command tests carry part of
        // this, so coverage runs need ffmpeg (CI sets PRESTRON_REQUIRE_FFMPEG=1).
        "src/cli/**": {
          lines: 87,
          functions: 90,
          branches: 81,
          statements: 87,
        },
        // Reached 84.2% lines / 85.6% functions / 80.0% branches (MASTER_PLAN 4.6).
        "src/ui/**": {
          lines: 81,
          functions: 82,
          branches: 76,
          statements: 81,
        },
      },
      reporter: ["text", "lcov", "html"],
    },
    globals: false,
    root: resolve(__dirname),
  },
});
