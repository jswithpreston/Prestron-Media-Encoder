/**
 * Adapter between the CLI/TUI and the core media-kind modules.
 *
 * The CLI/TUI only ever touch kinds through this file, so the core presets
 * and suggestion engine can evolve without rippling through the UI.
 */

import {
  KIND_PRESETS,
  AUDIO_RECIPES,
  resolveKindOptions,
  type AudioRecipe,
  type ResolvedKindOptions,
} from "../core/media/presets.js";
import { suggestKind } from "../core/media/suggest.js";
import type { ParsedEpisode } from "../core/scanner/episodeParser.js";
import type { MediaInfo } from "../core/probe/index.js";
import {
  MEDIA_KINDS,
  isMediaKind,
  type KindOption,
  type KindOptionEffect,
  type KindPreset,
  type MediaKind,
} from "../core/media/kind.js";
import { PROFILES, PRESETS } from "../core/policy/profiles.js";
import type { ScanOptions } from "../core/scanner/index.js";
import type { NormalizedOptions } from "./batchOptions.js";
import { getActiveConfig, kindConfig, type AudioChoice, type PrestronConfig } from "./config.js";

export { MEDIA_KINDS, isMediaKind };
export type { KindOption, KindOptionEffect, KindPreset, MediaKind };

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

/** Resolve option ids for a kind against the active preset table. */
export function resolveOptionIds(kind: MediaKind, ids: readonly string[]): ResolvedKindOptions {
  return resolveKindOptions(kind, ids, presetTable);
}

/** The merged effect of the options chosen in `opts` ({} without a kind). */
export function kindOptionEffect(
  opts: Pick<NormalizedOptions, "kind" | "options">,
): KindOptionEffect {
  if (opts.kind === null || opts.options.length === 0) return {};
  return resolveOptionIds(opts.kind, opts.options).effect;
}

/**
 * Check option ids for a kind. Returns an error message, or null when every id is valid.
 * Ids without a kind are an error: options belong to a kind.
 */
export function kindOptionsError(kind: MediaKind | null, ids: readonly string[]): string | null {
  if (ids.length === 0) return null;
  if (kind === null) {
    return `Error: --option needs a media kind (--kind ${MEDIA_KINDS.join("|")}); see "prestron kinds".`;
  }
  const { unknown } = resolveOptionIds(kind, ids);
  if (unknown.length === 0) return null;
  const valid = getKindPreset(kind).options.map((o) => o.id);
  return (
    `Error: unknown option${unknown.length > 1 ? "s" : ""} for kind ${kind}: ${unknown.join(", ")}. ` +
    `Valid: ${valid.join(", ") || "(none)"}.`
  );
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

function validProfile(p: string | undefined): KindSettings["profile"] | undefined {
  if (p === undefined) return undefined;
  return p === "auto" || p in PROFILES ? (p as KindSettings["profile"]) : undefined;
}

function validPreset(p: string | undefined): string | undefined {
  return p !== undefined && (PRESETS as readonly string[]).includes(p) ? p : undefined;
}

/**
 * Settings a kind implies: config `[kinds.<kind>]` > config `[defaults]` > kind preset.
 */
export function kindSettings(
  kind: MediaKind,
  cfg: PrestronConfig = getActiveConfig(),
): KindSettings {
  const p = getKindPreset(kind);
  const kc = kindConfig(kind, cfg);
  const dc = cfg.defaults ?? {};
  const presetProfile = validProfile(p.profileId) ?? "auto";
  return {
    profile: validProfile(kc.profile) ?? validProfile(dc.profile) ?? presetProfile,
    crf: kc.crf ?? dc.crf ?? p.crf ?? null,
    preset: validPreset(kc.preset) ?? validPreset(dc.preset) ?? validPreset(p.preset) ?? null,
  };
}

/** Audio recipe for a choice name, with an optional bitrate override. */
export function audioRecipe(choice: AudioChoice, bitrateKbps?: number): AudioRecipe {
  if (choice === "copy") return { codec: "copy" };
  const base = AUDIO_RECIPES[choice];
  const lossy = choice !== "flac";
  return lossy && bitrateKbps !== undefined ? { ...base, bitrateKbps } : { ...base };
}

/**
 * Audio override for a plan: the chosen recipe (options.audio), else config
 * `[kinds.<kind>].audio` > `[defaults].audio`; undefined = the kind preset decides.
 */
export function resolveAudioRecipe(
  opts: Pick<NormalizedOptions, "audio" | "kind">,
  cfg: PrestronConfig = getActiveConfig(),
): AudioRecipe | undefined {
  const kc = opts.kind !== null ? kindConfig(opts.kind, cfg) : {};
  const dc = cfg.defaults ?? {};
  const choice = opts.audio ?? kc.audio ?? dc.audio;
  if (choice === undefined) return undefined;
  return audioRecipe(choice, kc.audio_bitrate ?? dc.audio_bitrate);
}

/**
 * Fill in everything the user did not set explicitly (profile "auto", crf /
 * preset / audio / naming template null) from the chosen kind options >
 * config `[kinds.<kind>]` > `[defaults]` > the kind preset. With no kind,
 * only `[defaults]` applies.
 */
export function applyKindToOptions(
  opts: NormalizedOptions,
  cfg: PrestronConfig = getActiveConfig(),
): NormalizedOptions {
  const dc = cfg.defaults ?? {};
  if (opts.kind === null) {
    if (cfg.defaults === undefined) return opts;
    return {
      ...opts,
      profile: opts.profile === "auto" ? (validProfile(dc.profile) ?? "auto") : opts.profile,
      crf: opts.crf ?? dc.crf ?? null,
      preset: opts.preset ?? validPreset(dc.preset) ?? null,
      namingTemplate: opts.namingTemplate ?? dc.naming_template ?? null,
    };
  }
  const k = kindSettings(opts.kind, cfg);
  const kc = kindConfig(opts.kind, cfg);
  // Kind options are the user's choice: below explicit flags, above config and preset.
  const eff = kindOptionEffect(opts);
  return {
    ...opts,
    profile: opts.profile === "auto" ? k.profile : opts.profile,
    crf: opts.crf ?? eff.crf ?? k.crf,
    preset: opts.preset ?? validPreset(eff.preset) ?? k.preset,
    audio: opts.audio ?? eff.audio ?? null,
    namingTemplate:
      opts.namingTemplate ?? eff.namingTemplate ?? kc.naming_template ?? dc.naming_template ?? null,
  };
}

/** Scanner options for a kind: music scans audio files, every other kind (or none) scans video. */
export function scanOptionsForKind(
  kind: MediaKind | null | undefined,
  cfg: PrestronConfig = getActiveConfig(),
): ScanOptions {
  const ignore = cfg.scan?.ignore_dirs ?? [];
  return {
    mediaClass:
      kind !== null && kind !== undefined && getKindPreset(kind).mediaClass === "audio"
        ? "audio"
        : "video",
    ...(ignore.length > 0 ? { extraIgnoreDirs: [...ignore] } : {}),
  };
}

/** Noun for messages: "audio" for audio kinds, otherwise "video". */
export function mediaNoun(kind: MediaKind | null | undefined): "audio" | "video" {
  return scanOptionsForKind(kind).mediaClass === "audio" ? "audio" : "video";
}
