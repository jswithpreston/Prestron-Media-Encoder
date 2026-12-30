/**
 * Per-folder memory: the last kind and options chosen for a root folder, so
 * re-opening it (CLI or TUI) starts from the same settings.
 *
 * Stored as a small JSON file, keyed by the folder's realpath:
 *   `PRESTRON_FOLDER_MEMORY` > `$XDG_STATE_HOME/prestron/folders.json`
 *   > `~/.local/state/prestron/folders.json`.
 * This deliberately does not live in the SQLite journal.
 *
 * Only values the user chose are remembered (never config-derived fills),
 * so later config edits still apply. `force` and `overwrite` are never
 * remembered: they are one-off decisions.
 */

import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";

import { MEDIA_KINDS } from "../core/media/kind.js";
import { PROFILES, PRESETS } from "../core/policy/profiles.js";
import { AUDIO_CHOICES } from "./config.js";
import { parseOptionIds, type NormalizedOptions } from "./batchOptions.js";

const MAX_ENTRIES = 500;

const EntrySchema = z.object({
  kind: z.enum(MEDIA_KINDS).nullable().optional(),
  profile: z.enum(["auto", ...Object.keys(PROFILES)] as [string, ...string[]]).optional(),
  crf: z.int().min(0).max(51).nullable().optional(),
  preset: z.string().nullable().optional(),
  audio: z.enum(AUDIO_CHOICES).nullable().optional(),
  namingTemplate: z.string().nullable().optional(),
  branding: z.boolean().optional(),
  /** Kind option ids (see `prestron kinds`). */
  options: z.array(z.string().max(40)).max(64).optional(),
  updatedAt: z.string().optional(),
});

const FileSchema = z.object({
  version: z.literal(1),
  folders: z.record(z.string(), EntrySchema),
});

export type FolderMemoryEntry = z.infer<typeof EntrySchema>;

/** The remembered subset of NormalizedOptions. */
export type RememberedOptions = Partial<
  Pick<
    NormalizedOptions,
    "kind" | "profile" | "crf" | "preset" | "audio" | "namingTemplate" | "branding" | "options"
  >
>;

type Env = Record<string, string | undefined>;

export function folderMemoryPath(env: Env = process.env, home: string = homedir()): string {
  const explicit = env["PRESTRON_FOLDER_MEMORY"];
  if (explicit) return explicit;
  const xdg = env["XDG_STATE_HOME"];
  const base = xdg?.startsWith("/") ? xdg : join(home, ".local", "state");
  return join(base, "prestron", "folders.json");
}

/** Stable key for a folder: its realpath when it exists, else the resolved path. */
export function folderKey(root: string): string {
  try {
    return realpathSync(root);
  } catch {
    return resolve(root);
  }
}

function readAll(path: string): Record<string, FolderMemoryEntry> {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return {};
  }
  try {
    const res = FileSchema.safeParse(JSON.parse(text));
    return res.success ? res.data.folders : {};
  } catch {
    // A corrupt memory file is not worth failing a run over: start afresh.
    return {};
  }
}

function writeAll(path: string, folders: Record<string, FolderMemoryEntry>): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${String(process.pid)}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ version: 1, folders }, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

/** Remembered options for a folder, or null. Never throws. */
export function loadFolderMemory(
  root: string,
  path: string = folderMemoryPath(),
): RememberedOptions | null {
  const e = readAll(path)[folderKey(root)];
  if (!e) return null;
  const out: RememberedOptions = {};
  if (e.kind !== undefined) out.kind = e.kind;
  if (e.profile !== undefined) out.profile = e.profile as NormalizedOptions["profile"];
  if (e.crf !== undefined) out.crf = e.crf;
  if (e.preset !== undefined) {
    out.preset =
      e.preset !== null && (PRESETS as readonly string[]).includes(e.preset) ? e.preset : null;
  }
  if (e.audio !== undefined) out.audio = e.audio;
  if (e.namingTemplate !== undefined) out.namingTemplate = e.namingTemplate;
  if (e.branding !== undefined) out.branding = e.branding;
  if (e.options !== undefined) out.options = parseOptionIds(e.options);
  return out;
}

/**
 * Merge `opts` into the folder's entry and write it back. Never throws:
 * failing to remember settings must not fail an encode. Returns success.
 */
export function saveFolderMemory(
  root: string,
  opts: RememberedOptions,
  path: string = folderMemoryPath(),
  now: Date = new Date(),
): boolean {
  try {
    const all = readAll(path);
    const key = folderKey(root);
    all[key] = { ...all[key], ...opts, updatedAt: now.toISOString() };
    const entries = Object.entries(all);
    if (entries.length > MAX_ENTRIES) {
      entries.sort((a, b) => (b[1].updatedAt ?? "").localeCompare(a[1].updatedAt ?? ""));
      writeAll(path, Object.fromEntries(entries.slice(0, MAX_ENTRIES)));
    } else {
      writeAll(path, all);
    }
    return true;
  } catch {
    return false;
  }
}

/** Forget a folder. Returns true if an entry was removed. Never throws. */
export function forgetFolderMemory(root: string, path: string = folderMemoryPath()): boolean {
  try {
    const all = readAll(path);
    const key = folderKey(root);
    if (!(key in all)) return false;
    writeAll(path, Object.fromEntries(Object.entries(all).filter(([k]) => k !== key)));
    return true;
  } catch {
    return false;
  }
}
