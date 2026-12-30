/**
 * `prestron config get|set|unset|edit|path|list` — manage config.toml.
 */

import { Argument, Command } from "commander";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import {
  CONFIG_KEYS,
  CONFIG_TEMPLATE,
  ConfigError,
  coerceConfigValue,
  configPath,
  flattenConfig,
  formatConfigValue,
  getConfigValue,
  loadConfigFile,
  saveConfigFile,
  setConfigValue,
} from "./config.js";
import { ExitError, EXIT_FAILURES, EXIT_USAGE } from "./errors.js";

export interface ConfigIo {
  out: (s: string) => void;
  path: () => string;
  env: Record<string, string | undefined>;
  /** Run the editor; returns its exit status. */
  runEditor: (editor: string, file: string) => number;
}

const defaultIo = (): ConfigIo => ({
  out: (s) => {
    console.log(s);
  },
  path: () => configPath(),
  env: process.env,
  runEditor: (editor, file) => {
    // The editor string may carry flags ("code --wait"), so run it through the shell
    // with the file passed as a positional parameter (never interpolated).
    const r = spawnSync("sh", ["-c", `${editor} "$1"`, "prestron-config-edit", file], {
      stdio: "inherit",
    });
    return r.status ?? 1;
  },
});

function load(io: ConfigIo) {
  try {
    return loadConfigFile(io.path());
  } catch (err) {
    if (err instanceof ConfigError) throw new ExitError(EXIT_USAGE, `Error: ${err.message}`);
    throw err;
  }
}

function formatScalar(v: unknown): string {
  return typeof v === "string" ? v : JSON.stringify(v);
}

function wrap<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof ConfigError) throw new ExitError(EXIT_USAGE, `Error: ${err.message}`);
    throw err;
  }
}

export function makeConfigCommand(ioOverride?: Partial<ConfigIo>): Command {
  const io: ConfigIo = { ...defaultIo(), ...ioOverride };
  const keyArg = () =>
    new Argument("<key>", "Dotted key, e.g. kinds.anime.crf").choices(CONFIG_KEYS);

  const cmd = new Command("config").description(
    "Show or change settings in config.toml (defaults per kind, binary paths, naming, ignore dirs)",
  );
  cmd.addHelpText(
    "after",
    `
File: $XDG_CONFIG_HOME/prestron/config.toml (default ~/.config/prestron/config.toml;
PRESTRON_CONFIG overrides the path).
Precedence: CLI flags > per-folder memory > [kinds.<kind>] > [defaults] > kind preset > built-in.
Note: "config set" and "config unset" rewrite the file, so comments are not kept.

Examples:
  prestron config set kinds.anime.crf 19
  prestron config set binaries.ffmpeg /opt/ffmpeg/bin/ffmpeg
  prestron config set scan.ignore_dirs "Bonus,Commentary"
  prestron config get defaults.preset
  prestron config list`,
  );

  cmd
    .command("path")
    .description("Print the config file path")
    .action(() => {
      io.out(io.path());
    });

  cmd
    .command("get")
    .description("Print one setting (exit 1 if it is not set)")
    .addArgument(keyArg())
    .action((key: string) => {
      const v = wrap(() => getConfigValue(load(io), key));
      if (v === undefined) throw new ExitError(EXIT_FAILURES, `${key} is not set.`);
      io.out(Array.isArray(v) ? v.join(",") : formatScalar(v));
    });

  cmd
    .command("set")
    .description("Set one setting (validated before the file is written)")
    .addArgument(keyArg())
    .argument("<value>", "Value (lists are comma-separated)")
    .action((key: string, value: string) => {
      const next = wrap(() => setConfigValue(load(io), key, coerceConfigValue(key, value)));
      wrap(() => {
        saveConfigFile(next, io.path());
      });
      io.out(`${key} = ${formatConfigValue(getConfigValue(next, key))}`);
    });

  cmd
    .command("unset")
    .description("Remove one setting")
    .addArgument(keyArg())
    .action((key: string) => {
      const cur = load(io);
      if (getConfigValue(cur, key) === undefined) {
        io.out(`${key} was not set.`);
        return;
      }
      const next = wrap(() => setConfigValue(cur, key, undefined));
      wrap(() => {
        saveConfigFile(next, io.path());
      });
      io.out(`Removed ${key}.`);
    });

  cmd
    .command("list")
    .description("List the settings in the file (--keys: every available key)")
    .option("--json", "Output JSON")
    .option("--keys", "List every key that can be set")
    .action((opts: { json?: boolean; keys?: boolean }) => {
      if (opts.keys) {
        io.out(opts.json ? JSON.stringify(CONFIG_KEYS, null, 2) : CONFIG_KEYS.join("\n"));
        return;
      }
      const cfg = load(io);
      if (opts.json) {
        io.out(JSON.stringify(cfg, null, 2));
        return;
      }
      const entries = flattenConfig(cfg);
      if (entries.length === 0) {
        io.out(`No settings in ${io.path()} (built-in defaults apply).`);
        return;
      }
      for (const [k, v] of entries) io.out(`${k} = ${formatConfigValue(v)}`);
    });

  cmd
    .command("edit")
    .description("Open config.toml in $VISUAL / $EDITOR (creates a commented template)")
    .action(() => {
      const file = io.path();
      if (!existsSync(file)) {
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
        writeFileSync(file, CONFIG_TEMPLATE, { mode: 0o600 });
      }
      const pick = (v: string | undefined) => (v !== undefined && v.trim() !== "" ? v : undefined);
      const editor = pick(io.env["VISUAL"]) ?? pick(io.env["EDITOR"]) ?? "vi";
      const status = io.runEditor(editor, file);
      if (status !== 0) {
        throw new ExitError(
          EXIT_FAILURES,
          `Editor "${editor}" exited with status ${String(status)}.`,
        );
      }
      // Validate what the user saved so mistakes show up now, not on the next encode.
      load(io);
      io.out(`Saved ${file}.`);
    });

  return cmd;
}
