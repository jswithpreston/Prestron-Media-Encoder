/**
 * Option precedence, in one place (highest first):
 *
 *   1. CLI flags (or the TUI's choices in this session)
 *   2. the active batch's stored options (resume must not change settings mid-batch)
 *   3. per-folder memory (last kind and options chosen for this folder)
 *   4. options stored with an earlier, finished batch for this folder
 *   5. config file: [kinds.<kind>] then [defaults]   (filled in at plan time)
 *   6. the kind preset                                (filled in at plan time)
 *   7. built-in defaults
 *
 * Kind option ids (`--option`) travel with the kind through layers 1-4; they
 * are reset when the kind changes and validated against the final kind.
 *
 * Layers 1-4 produce NormalizedOptions here. Layers 5-6 only fill what is
 * still unset (null / "auto"), in `applyKindToOptions` (src/cli/kinds.ts).
 * `defaults.kind` and `defaults.branding` are needed before planning, so they
 * are applied here, below every user-chosen layer.
 */

import {
  DEFAULT_OPTIONS,
  normalizeOptions,
  type NormalizedOptions,
  type RawOptionFlags,
} from "./batchOptions.js";
import { getActiveConfig, type PrestronConfig } from "./config.js";
import { ExitError, EXIT_USAGE } from "./errors.js";
import { kindOptionsError, resolveOptionIds } from "./kinds.js";
import type { RememberedOptions } from "./folderMemory.js";

export type KindSource = "cli" | "batch" | "memory" | "config" | null;

export interface LayerInput {
  cli: RawOptionFlags;
  /** Options stored with the latest batch for the folder (journal). */
  stored?: NormalizedOptions | null | undefined;
  /** True when `stored` belongs to a batch that is still active. */
  storedActive?: boolean | undefined;
  memory?: RememberedOptions | null | undefined;
  config?: PrestronConfig | undefined;
}

export interface LayeredOptions {
  options: NormalizedOptions;
  /** Where the kind came from (for the "using remembered kind" note). */
  kindSource: KindSource;
}

function definedOnly<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

export function resolveLayeredOptions(input: LayerInput): LayeredOptions {
  const cfg = input.config ?? getActiveConfig();
  const builtin: NormalizedOptions = {
    ...DEFAULT_OPTIONS,
    ...(cfg.defaults?.branding !== undefined ? { branding: cfg.defaults.branding } : {}),
  };

  let base: NormalizedOptions;
  let kindSource: KindSource = null;
  const active = Boolean(input.stored && input.storedActive);
  if (input.stored && active) {
    base = input.stored;
    if (base.kind !== null) kindSource = "batch";
  } else {
    base = input.stored ?? builtin;
    if (input.stored?.kind != null) kindSource = "batch";
    if (input.memory) {
      const kindChanged =
        input.memory.kind !== undefined && (input.memory.kind ?? null) !== base.kind;
      base = {
        ...base,
        // Option ids belong to a kind: a remembered kind without options starts clean.
        ...(kindChanged ? { options: [] } : {}),
        ...definedOnly(input.memory),
      };
      if (input.memory.kind != null) kindSource = "memory";
    }
  }

  const options = normalizeOptions(input.cli, base);
  if (input.cli.kind !== undefined) kindSource = "cli";
  if (options.kind === null && !active && cfg.defaults?.kind !== undefined) {
    options.kind = cfg.defaults.kind;
    kindSource = "config";
  }
  if (options.kind === null) kindSource = null;
  // Typed --option ids must be valid for the kind; remembered / stored ones that a newer
  // version no longer offers are dropped quietly.
  if (input.cli.option !== undefined) {
    const err = kindOptionsError(options.kind, options.options);
    if (err) throw new ExitError(EXIT_USAGE, err);
  }
  options.options =
    options.kind === null ? [] : resolveOptionIds(options.kind, options.options).ids;
  return { options, kindSource };
}

/** The planning options a user typed, in the shape folder memory stores. */
export function rememberableFromFlags(raw: RawOptionFlags): RememberedOptions {
  const n = normalizeOptions(raw, { ...DEFAULT_OPTIONS, branding: true });
  const out: RememberedOptions = {};
  if (raw.kind !== undefined) out.kind = n.kind;
  if (raw.profile !== undefined) out.profile = n.profile;
  if (raw.crf !== undefined) out.crf = n.crf;
  if (raw.preset !== undefined) out.preset = n.preset;
  if (raw.audio !== undefined) out.audio = n.audio;
  if (raw.namingTemplate !== undefined) out.namingTemplate = n.namingTemplate;
  if (raw.branding !== undefined) out.branding = n.branding;
  if (raw.option !== undefined) out.options = n.options;
  return out;
}

/** One-line note for the CLI/TUI when a kind was not typed this time. */
export function kindNote(kind: string | null, source: KindSource): string | null {
  if (kind === null) return null;
  switch (source) {
    case "memory":
      return `Using remembered kind ${kind} for this folder (override with --kind).`;
    case "config":
      return `Using kind ${kind} from config defaults.kind (override with --kind).`;
    default:
      return null;
  }
}
