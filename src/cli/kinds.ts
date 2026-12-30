/**
 * Adapter between the CLI/TUI and the core media-kind modules.
 *
 * The CLI/TUI only ever touch kinds through this file, so the core presets
 * and suggestion engine can evolve without rippling through the UI.
 */

import { KIND_PRESETS } from "../core/media/presets.js";
import { suggestKind } from "../core/media/suggest.js";
import type { ParsedEpisode } from "../core/scanner/episodeParser.js";
import type { MediaInfo } from "../core/probe/index.js";
import { MEDIA_KINDS, isMediaKind, type KindPreset, type MediaKind } from "../core/media/kind.js";
import { PROFILES, PRESETS } from "../core/policy/profiles.js";
import type { ScanOptions } from "../core/scanner/index.js";
import type { NormalizedOptions } from "./batchOptions.js";

export { MEDIA_KINDS, isMediaKind };
export type { KindPreset, MediaKind };

let presetTable: Record<MediaKind, KindPreset> = KIND_PRESETS;

/** Override the preset table (core registry hook and tests). */
export function setKindPresets(t: Record<MediaKind, KindPreset> | null): void {
  presetTable = t ?? KIND_PRESETS;
}

export function getKindPreset(kind: MediaKind): KindPreset {
  return presetTable[kind];
}

export function listKindPresets(): KindPreset[] {
  return MEDIA_KINDS.map((k) => presetTable[k]);
}

export interface KindCandidate {
  kind: MediaKind;
  /** 0..1 */
  score: number;
  reason: string;
}

export interface KindSuggestionInput {
  path: string;
  mediaInfo: MediaInfo | null;
  parentDir?: string | undefined;
  episode?: ParsedEpisode | null | undefined;
}

/** Ranked kind candidates for a set of scanned/probed files (best first, all kinds). */
export function suggestKinds(files: readonly KindSuggestionInput[]): KindCandidate[] {
  return suggestKind(
    files.map((f) => ({
      path: f.path,
      parentDir: f.parentDir,
      episode: f.episode,
      ...(f.mediaInfo ? { mediaInfo: f.mediaInfo } : {}),
    })),
  );
}

/** Concrete encode settings a kind implies. */
export interface KindSettings {
  profile: NormalizedOptions["profile"];
  crf: number | null;
  preset: string | null;
}

export function kindSettings(kind: MediaKind): KindSettings {
  const p = getKindPreset(kind);
  const profile =
    p.profileId !== undefined && p.profileId in PROFILES
      ? (p.profileId as KindSettings["profile"])
      : "auto";
  const preset =
    p.preset !== undefined && (PRESETS as readonly string[]).includes(p.preset) ? p.preset : null;
  return { profile, crf: p.crf ?? null, preset };
}

/**
 * Fill in kind defaults for anything the user did not set explicitly:
 * profile "auto", crf null and preset null are replaced by the preset's values.
 */
export function applyKindToOptions(opts: NormalizedOptions): NormalizedOptions {
  if (opts.kind === null) return opts;
  const k = kindSettings(opts.kind);
  return {
    ...opts,
    profile: opts.profile === "auto" ? k.profile : opts.profile,
    crf: opts.crf ?? k.crf,
    preset: opts.preset ?? k.preset,
  };
}

/** Pull a CRF out of a suggestion tip such as "CRF 16 for archival". */
export function suggestionCrf(tip: string): number | null {
  const m = /\bCRF\s*(?:to\s*)?(\d{1,2})\b/i.exec(tip);
  if (!m) return null;
  const n = Number(m[1]);
  return n >= 0 && n <= 51 ? n : null;
}

/** Scanner options for a kind: music scans audio files, every other kind (or none) scans video. */
export function scanOptionsForKind(kind: MediaKind | null | undefined): ScanOptions {
  return {
    mediaClass:
      kind !== null && kind !== undefined && getKindPreset(kind).mediaClass === "audio"
        ? "audio"
        : "video",
  };
}

/** Noun for messages: "audio" for audio kinds, otherwise "video". */
export function mediaNoun(kind: MediaKind | null | undefined): "audio" | "video" {
  return scanOptionsForKind(kind).mediaClass === "audio" ? "audio" : "video";
}
