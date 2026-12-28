/**
 * Prestron Media Encoder — entry point.
 *
 * IMPORTANT: suppressSqliteExperimentalWarning() is called synchronously
 * as the very first statement so it is in place before any dynamic import
 * of node:sqlite (which happens lazily when the CLI commands touch the DB).
 */

// Must be first — before any import that might trigger node:sqlite
import { suppressSqliteExperimentalWarning } from "../platform/suppressExperimentalWarning.js";
suppressSqliteExperimentalWarning();

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { CommanderError } from "commander";

import { registerSignalHandlers } from "../platform/signals.js";
import { ExitError } from "../cli/index.js";
import { EXIT_USAGE } from "../cli/errors.js";
import { buildProgram } from "./program.js";

registerSignalHandlers();

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

async function getVersion(): Promise<string> {
  try {
    const pkgPath = join(__dirname, "../../package.json");
    const raw = await readFile(pkgPath, "utf8");
    const pkg = JSON.parse(raw) as { version: string };
    return pkg.version;
  } catch {
    return "0.0.0";
  }
}

async function main(): Promise<void> {
  const version = await getVersion();
  const program = buildProgram(version, getVersion);
  try {
    await program.parseAsync(process.argv);
  } catch (err) {
    if (err instanceof CommanderError) {
      // Help / version exit 0; every other commander failure is a usage error.
      process.exit(err.exitCode === 0 ? 0 : EXIT_USAGE);
    }
    throw err;
  }
}

main().catch((err: unknown) => {
  if (err instanceof ExitError) {
    if (err.message) console.error(err.message);
    process.exit(err.exitCode);
  }
  const msg = err instanceof Error ? err.message : String(err);
  console.error("[prestron] Fatal:", msg);
  process.exit(1);
});
