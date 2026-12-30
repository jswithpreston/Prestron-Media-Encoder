/**
 * User configuration file: `$XDG_CONFIG_HOME/prestron/config.toml`
 * (fallback `~/.config/prestron/config.toml`; `PRESTRON_CONFIG` overrides the path).
 *
 * Precedence for planning options (highest first):
 *   CLI flags > per-folder memory > config `[kinds.<kind>]` > config `[defaults]`
 *   > kind preset > built-in defaults.
 * Binary paths: flag > environment variable > config `[binaries]` > "ffmpeg"/"ffprobe".
 *
 * The file is parsed with smol-toml and validated with zod; unknown keys are an
 * error so typos do not silently do nothing.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parse as parseToml, stringify as stringifyToml, TomlError } from "smol-toml";
import { z } from "zod";

import { MEDIA_KINDS, type MediaKind } from "../core/media/kind.js";
import { PROFILES, PRESETS } from "../core/policy/profiles.js";
import { ExitError, EXIT_USAGE } from "./errors.js";

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

/** Audio recipe names accepted by `--audio` and the config file. */
export const AUDIO_CHOICES = ["opus", "flac", "aac", "mp3", "copy"] as const;
export type AudioChoice = (typeof AUDIO_CHOICES)[number];

const PROFILE_CHOICES = ["auto", ...Object.keys(PROFILES)] as [string, ...string[]];

const crfSchema = z.int().min(0).max(51);

/** Settings that may appear under `[defaults]` and `[kinds.<kind>]`. */
const planningShape = {
  profile: z.enum(PROFILE_CHOICES).optional(),
  crf: crfSchema.optional(),
  preset: z.enum(PRESETS).optional(),
  audio: z.enum(AUDIO_CHOICES).optional(),
  audio_bitrate: z.int().min(32).max(512).optional(),
  naming_template: z.string().min(1).optional(),
};

const kindSectionSchema = z.strictObject(planningShape);

const defaultsSchema = z.strictObject({
  ...planningShape,
  kind: z.enum(MEDIA_KINDS).optional(),
  branding: z.boolean().optional(),
});

export const ConfigSchema = z.strictObject({
  defaults: defaultsSchema.optional(),
  kinds: z
    .strictObject(
      Object.fromEntries(MEDIA_KINDS.map((k) => [k, kindSectionSchema.optional()])) as Record<
        MediaKind,
        z.ZodOptional<typeof kindSectionSchema>
      >,
    )
    .optional(),
  binaries: z
    .strictObject({
      ffmpeg: z.string().min(1).optional(),
      ffprobe: z.string().min(1).optional(),
    })
    .optional(),
  scan: z
    .strictObject({
      ignore_dirs: z.array(z.string().min(1)).optional(),
    })
    .optional(),
});

export type PrestronConfig = z.infer<typeof ConfigSchema>;
export type KindConfig = z.infer<typeof kindSectionSchema>;

// ---------------------------------------------------------------------------
// Keys (for get/set/unset and shell completion)
// ---------------------------------------------------------------------------

type KeyType = "string" | "int" | "bool" | "list";

interface KeyInfo {
  type: KeyType;
  /** Allowed values, when the key is an enum. */
  choices?: readonly string[];
}

const PLANNING_KEYS: Record<string, KeyInfo> = {
  profile: { type: "string", choices: PROFILE_CHOICES },
  crf: { type: "int" },
  preset: { type: "string", choices: PRESETS },
  audio: { type: "string", choices: AUDIO_CHOICES },
  audio_bitrate: { type: "int" },
  naming_template: { type: "string" },
};

function buildKeyTable(): Record<string, KeyInfo> {
  const t: Record<string, KeyInfo> = {};
  for (const [k, v] of Object.entries(PLANNING_KEYS)) t[`defaults.${k}`] = v;
  t["defaults.kind"] = { type: "string", choices: MEDIA_KINDS };
  t["defaults.branding"] = { type: "bool" };
  for (const kind of MEDIA_KINDS) {
    for (const [k, v] of Object.entries(PLANNING_KEYS)) t[`kinds.${kind}.${k}`] = v;
  }
  t["binaries.ffmpeg"] = { type: "string" };
  t["binaries.ffprobe"] = { type: "string" };
  t["scan.ignore_dirs"] = { type: "list" };
  return t;
}

const KEY_TABLE = buildKeyTable();

/** Every settable dotted key, in a stable order. */
export const CONFIG_KEYS: readonly string[] = Object.keys(KEY_TABLE);

export function isConfigKey(key: string): boolean {
  return Object.prototype.hasOwnProperty.call(KEY_TABLE, key);
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

type Env = Record<string, string | undefined>;

/** Resolved config file path (`PRESTRON_CONFIG` > `$XDG_CONFIG_HOME` > `~/.config`). */
export function configPath(env: Env = process.env, home: string = homedir()): string {
  const explicit = env["PRESTRON_CONFIG"];
  if (explicit) return explicit;
  const xdg = env["XDG_CONFIG_HOME"];
  const base = xdg?.startsWith("/") ? xdg : join(home, ".config");
  return join(base, "prestron", "config.toml");
}

// ---------------------------------------------------------------------------
// Parse / load / save
// ---------------------------------------------------------------------------

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

function describeIssues(err: z.ZodError): string {
  return err.issues
    .map((i) => {
      const where = i.path.length > 0 ? i.path.join(".") : "(root)";
      return `  ${where}: ${i.message}`;
    })
    .join("\n");
}

/** Parse and validate TOML text. Throws ConfigError with a readable message. */
export function parseConfig(text: string, source = "config.toml"): PrestronConfig {
  let raw: unknown;
  try {
    raw = parseToml(text);
  } catch (err) {
    const msg = err instanceof TomlError ? err.message : String(err);
    throw new ConfigError(`${source}: invalid TOML: ${msg}`);
  }
  const res = ConfigSchema.safeParse(raw);
  if (!res.success) {
    throw new ConfigError(`${source}: invalid settings:\n${describeIssues(res.error)}`);
  }
  return res.data;
}

/** Read the config file; a missing file is an empty config. */
export function loadConfigFile(path: string = configPath()): PrestronConfig {
  if (!existsSync(path)) return {};
  return parseConfig(readFileSync(path, "utf8"), path);
}

/** Validate, then write atomically (temp file + rename). Comments are not preserved. */
export function saveConfigFile(cfg: PrestronConfig, path: string = configPath()): void {
  const valid = ConfigSchema.parse(cfg);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${String(process.pid)}.tmp`;
  writeFileSync(tmp, `${CONFIG_HEADER}${stringifyToml(prune(valid))}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

const CONFIG_HEADER =
  "# Prestron Media Encoder configuration. See `prestron config --help`.\n" +
  "# Precedence: CLI flags > per-folder memory > [kinds.<kind>] > [defaults] > kind preset.\n\n";

/** Drop empty tables so the written file stays tidy. */
function prune(v: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(v)) {
    if (val === undefined) continue;
    if (typeof val === "object" && val !== null && !Array.isArray(val)) {
      const inner = prune(val as Record<string, unknown>);
      if (Object.keys(inner).length > 0) out[k] = inner;
    } else {
      out[k] = val;
    }
  }
  return out;
}

/** Commented starter file written by `prestron config edit` when none exists. */
export const CONFIG_TEMPLATE = `# Prestron Media Encoder configuration.
# Precedence: CLI flags > per-folder memory > [kinds.<kind>] > [defaults] > kind preset.
# Every key is optional. Run \`prestron config list\` to see what is set.

[defaults]
# kind = "series"            # anime | series | movie | music | musicVideo
# profile = "auto"           # auto | movie | series | anime | conservative
# crf = 22                   # 0-51; applies to every kind unless [kinds.*] sets it
# preset = "medium"          # x265 preset
# audio = "opus"             # opus | flac | aac | mp3 | copy
# audio_bitrate = 160        # kbps, for lossy audio recipes
# naming_template = "{title} - S{season:02}E{episode:02}.{ext}"
# branding = true            # embed the "Encoded by" metadata tag

# [kinds.anime]
# crf = 19
# preset = "slower"

# [kinds.music]
# audio = "flac"

[binaries]
# ffmpeg = "/usr/bin/ffmpeg"
# ffprobe = "/usr/bin/ffprobe"

[scan]
# ignore_dirs = ["Bonus", "Commentary"]   # added to the built-in list (Extras, Samples, Trailers, ...)
`;

// ---------------------------------------------------------------------------
// Dotted-key access
// ---------------------------------------------------------------------------

function splitKey(key: string): string[] {
  if (!isConfigKey(key)) {
    throw new ConfigError(
      `Unknown config key "${key}". Run \`prestron config list --keys\` to see every key.`,
    );
  }
  return key.split(".");
}

/** Value at a dotted key, or undefined when unset. */
export function getConfigValue(cfg: PrestronConfig, key: string): unknown {
  let cur: unknown = cfg;
  for (const part of splitKey(key)) {
    if (typeof cur !== "object" || cur === null) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

/** Convert the string typed on the command line to the key's type. */
export function coerceConfigValue(key: string, value: string): unknown {
  splitKey(key);
  const info = KEY_TABLE[key];
  if (!info) throw new ConfigError(`Unknown config key "${key}".`);
  switch (info.type) {
    case "int": {
      const n = Number(value);
      if (!Number.isInteger(n)) throw new ConfigError(`${key} must be an integer, got "${value}".`);
      return n;
    }
    case "bool": {
      const v = value.toLowerCase();
      if (["true", "yes", "on", "1"].includes(v)) return true;
      if (["false", "no", "off", "0"].includes(v)) return false;
      throw new ConfigError(`${key} must be true or false, got "${value}".`);
    }
    case "list":
      return value
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s !== "");
    case "string":
      if (info.choices && !info.choices.includes(value)) {
        throw new ConfigError(`${key} must be one of ${info.choices.join(", ")}, got "${value}".`);
      }
      return value;
  }
}

/** Return a new config with `key` set (value already typed) and validated. */
export function setConfigValue(cfg: PrestronConfig, key: string, value: unknown): PrestronConfig {
  const parts = splitKey(key);
  const next = structuredClone(cfg) as Record<string, unknown>;
  let cur = next;
  for (const part of parts.slice(0, -1)) {
    const child = cur[part];
    if (typeof child !== "object" || child === null) cur[part] = {};
    cur = cur[part] as Record<string, unknown>;
  }
  const last = parts[parts.length - 1] ?? key;
  // prune() drops undefined values, so assigning undefined removes the key.
  cur[last] = value;
  const res = ConfigSchema.safeParse(prune(next));
  if (!res.success)
    throw new ConfigError(`Invalid value for ${key}:\n${describeIssues(res.error)}`);
  return res.data;
}

/** Flatten to `[dotted key, value]` pairs for every key that is set. */
export function flattenConfig(cfg: PrestronConfig): [string, unknown][] {
  const out: [string, unknown][] = [];
  for (const key of CONFIG_KEYS) {
    const v = getConfigValue(cfg, key);
    if (v !== undefined) out.push([key, v]);
  }
  return out;
}

/** TOML-style rendering of one value for `config get` / `config list`. */
export function formatConfigValue(v: unknown): string {
  if (typeof v === "string") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map((x) => JSON.stringify(x)).join(", ")}]`;
  return String(v);
}

// ---------------------------------------------------------------------------
// Active config (process-wide; loaded once by the program's preAction hook)
// ---------------------------------------------------------------------------

let active: PrestronConfig = {};

export function getActiveConfig(): PrestronConfig {
  return active;
}

/** Replace the active config (tests; `null` resets to empty). */
export function setActiveConfig(cfg: PrestronConfig | null): void {
  active = cfg ?? {};
}

/** Load the config file into the active config; a broken file is a usage error. */
export function activateConfigFromDisk(path: string = configPath()): PrestronConfig {
  try {
    active = loadConfigFile(path);
  } catch (err) {
    if (err instanceof ConfigError) {
      throw new ExitError(
        EXIT_USAGE,
        `Error: ${err.message}\nFix the file (prestron config edit) or set PRESTRON_CONFIG to another path.`,
      );
    }
    throw err;
  }
  return active;
}

/** Per-kind section of the active config (empty object when absent). */
export function kindConfig(kind: MediaKind, cfg: PrestronConfig = active): KindConfig {
  return cfg.kinds?.[kind] ?? {};
}
