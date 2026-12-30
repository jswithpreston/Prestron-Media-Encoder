/**
 * Normalised batch options: the stable, serialisable subset of flags that
 * defines *how* a batch is planned. Stored in the journal (batches.options_json)
 * and used as defaults by `prestron resume`.
 */

import { PROFILES, PRESETS, type ProfileName } from "../core/policy/profiles.js";
import { MEDIA_KINDS, isMediaKind, type MediaKind } from "../core/media/kind.js";
import { ExitError, EXIT_USAGE } from "./errors.js";
import { AUDIO_CHOICES, type AudioChoice } from "./config.js";

function isAudioChoice(v: unknown): v is AudioChoice {
  return typeof v === "string" && (AUDIO_CHOICES as readonly string[]).includes(v);
}

export interface NormalizedOptions {
  /** "auto" lets the classifier choose. */
  profile: ProfileName;
  crf: number | null;
  preset: string | null;
  force: boolean;
  overwrite: boolean;
  namingTemplate: string | null;
  branding: boolean;
  /** Chosen media kind (applies the kind preset); null = classifier decides. */
  kind: MediaKind | null;
  /** Audio recipe override; null = the kind preset (or config) decides. */
  audio: AudioChoice | null;
  /**
   * Segment-based checkpointing (mid-file resume). null = auto: on for video longer
   * than 20 minutes, off otherwise; never for audio-only or copy plans.
   */
  resumable: boolean | null;
  /**
   * Kind option ids toggled on (see KIND_PRESETS[kind].options and `prestron kinds`).
   * Only meaningful together with `kind`; reset when the kind changes.
   */
  options: string[];
}

export const DEFAULT_OPTIONS: NormalizedOptions = {
  profile: "auto",
  crf: null,
  preset: null,
  force: false,
  overwrite: false,
  namingTemplate: null,
  branding: true,
  kind: null,
  audio: null,
  resumable: null,
  options: [],
};

export interface RawOptionFlags {
  profile?: string | undefined;
  kind?: string | undefined;
  crf?: string | number | undefined;
  preset?: string | undefined;
  force?: boolean | undefined;
  overwrite?: boolean | undefined;
  namingTemplate?: string | undefined;
  /** commander's `--no-branding` yields `branding: false`. */
  branding?: boolean | undefined;
  audio?: string | undefined;
  /** `--resumable` / `--no-resumable`. */
  resumable?: boolean | undefined;
  /** `--option <id>` (repeatable): kind option ids. */
  option?: string[] | undefined;
}

/** Shape of a kind option id. */
export const OPTION_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

const PRESET_NAMES: readonly string[] = [...PRESETS];

/** Validate raw CLI flags; throws ExitError(2) on invalid values. */
export function validateFlags(raw: RawOptionFlags): void {
  if (raw.kind !== undefined && !isMediaKind(raw.kind)) {
    throw new ExitError(
      EXIT_USAGE,
      `Error: --kind must be one of ${MEDIA_KINDS.join(", ")}, got "${raw.kind}".`,
    );
  }
  if (raw.audio !== undefined && !isAudioChoice(raw.audio)) {
    throw new ExitError(
      EXIT_USAGE,
      `Error: --audio must be one of ${AUDIO_CHOICES.join(", ")}, got "${raw.audio}".`,
    );
  }
  for (const id of raw.option ?? []) {
    if (!OPTION_ID_RE.test(id)) {
      throw new ExitError(
        EXIT_USAGE,
        `Error: --option expects an option id such as "crf-18" (see "prestron kinds"), got "${id}".`,
      );
    }
  }
  if (raw.crf !== undefined) {
    const crf = Number(raw.crf);
    if (!Number.isInteger(crf) || crf < 0 || crf > 51) {
      throw new ExitError(
        EXIT_USAGE,
        `Error: --crf must be an integer between 0 and 51, got "${String(raw.crf)}".`,
      );
    }
  }
  if (raw.preset !== undefined && !PRESET_NAMES.includes(raw.preset)) {
    throw new ExitError(
      EXIT_USAGE,
      `Error: --preset must be one of ${PRESET_NAMES.join(", ")}, got "${raw.preset}".`,
    );
  }
  if (raw.profile !== undefined && raw.profile !== "auto" && !(raw.profile in PROFILES)) {
    throw new ExitError(
      EXIT_USAGE,
      `Error: --profile must be auto or one of ${Object.keys(PROFILES).join(", ")}, got "${raw.profile}".`,
    );
  }
}

/**
 * Merge explicit flags over defaults (stored options on resume).
 * Only flags that were actually supplied override.
 */
export function normalizeOptions(
  raw: RawOptionFlags,
  base: NormalizedOptions = DEFAULT_OPTIONS,
): NormalizedOptions {
  const kind = raw.kind !== undefined && isMediaKind(raw.kind) ? raw.kind : base.kind;
  // Option ids belong to a kind: switching kind without new --option flags clears them.
  const options =
    raw.option !== undefined ? dedupe(raw.option) : kind === base.kind ? base.options : [];
  return {
    profile: (raw.profile as ProfileName | undefined) ?? base.profile,
    crf: raw.crf !== undefined ? Number(raw.crf) : base.crf,
    preset: raw.preset ?? base.preset,
    force: raw.force ?? base.force,
    overwrite: raw.overwrite ?? base.overwrite,
    namingTemplate: raw.namingTemplate ?? base.namingTemplate,
    branding: raw.branding ?? base.branding,
    kind,
    audio: isAudioChoice(raw.audio) ? raw.audio : base.audio,
    resumable: raw.resumable ?? base.resumable,
    options,
  };
}

function dedupe(ids: readonly string[]): string[] {
  return [...new Set(ids)];
}

/** Valid option ids from an untrusted value (stored JSON, memory file). */
export function parseOptionIds(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return dedupe(v.filter((x): x is string => typeof x === "string" && OPTION_ID_RE.test(x)));
}

/**
 * Parse a stored `options_json`. Understands the current normalised shape and
 * the legacy shapes written by earlier versions (CLI: raw commander opts with
 * string `crf`; TUI: crfOverride / presetOverride / brandingEnabled).
 */
export function parseStoredOptions(json: string | undefined): NormalizedOptions | null {
  if (!json) return null;
  let o: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(json);
    if (typeof parsed !== "object" || parsed === null) return null;
    o = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  const num = (v: unknown): number | null => {
    if (v === null || v === undefined || v === "") return null;
    const n = Number(v);
    return Number.isInteger(n) && n >= 0 && n <= 51 ? n : null;
  };
  const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
  const profileRaw = str(o["profile"]);
  const profile: ProfileName =
    profileRaw !== null && (profileRaw === "auto" || profileRaw in PROFILES)
      ? (profileRaw as ProfileName)
      : "auto";
  const presetRaw = str(o["preset"] ?? o["presetOverride"]);
  return {
    profile,
    crf: num(o["crf"] ?? o["crfOverride"]),
    preset: presetRaw !== null && PRESET_NAMES.includes(presetRaw) ? presetRaw : null,
    force: o["force"] === true,
    overwrite: o["overwrite"] === true,
    namingTemplate: str(o["namingTemplate"]),
    branding: (o["branding"] ?? o["brandingEnabled"]) !== false,
    kind: typeof o["kind"] === "string" && isMediaKind(o["kind"]) ? o["kind"] : null,
    audio: isAudioChoice(o["audio"]) ? o["audio"] : null,
    resumable: typeof o["resumable"] === "boolean" ? o["resumable"] : null,
    options: parseOptionIds(o["options"]),
  };
}

export function serializeOptions(o: NormalizedOptions): string {
  return JSON.stringify(o);
}
