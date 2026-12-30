/**
 * Plan builder — pure function, no I/O.
 *
 * Takes MediaInfo + classification + capabilities and returns an EncodePlan
 * that fully describes what ffmpeg will do. --dry-run simply prints this plan.
 */

import { createHash } from "node:crypto";
import { dirname, join, relative, resolve, isAbsolute, sep } from "node:path";
import type { FfmpegCapabilities } from "../ffmpeg/capabilities.js";
import type { MediaInfo } from "../probe/index.js";
import type { ClassificationResult } from "../classifier/index.js";
import type { ParsedEpisode } from "../scanner/episodeParser.js";
import { buildOutputName, appendToStem } from "../naming/index.js";
import { lookupCompressionRatio } from "../estimation/heuristics.js";
import { type Profile, type ProfileName, PROFILES, PRESETS } from "./profiles.js";
import type { MediaKind } from "../media/kind.js";
import { KIND_PRESETS, AUDIO_RECIPES, type AudioRecipe } from "../media/presets.js";
import { isCommentaryTitle, languageMatches, normalizeLanguage } from "../media/languages.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** "none" = audio-only output (no video stream is written). */
export type VideoAction = "encode" | "copy" | "none";

export interface PlanOptions {
  profileOverride?: ProfileName | undefined;
  crfOverride?: number | undefined;
  presetOverride?: string | undefined;
  /** Encode even if the source codec is already HEVC/AV1/VP9. */
  force?: boolean | undefined;
  /** Embed 'Encoded by PrestonCash' in output metadata. Default: true. */
  brandingEnabled?: boolean | undefined;
  dryRun?: boolean | undefined;
  episode?: ParsedEpisode | null | undefined;
  namingTemplate?: string | undefined;
  /**
   * What to do with attached cover art (default "copy"). Matroska has no attached_pic
   * disposition for stream-copied pictures, so a copied cover appears as an extra
   * 1-frame video track; use "drop" to omit it.
   */
  coverArt?: "copy" | "drop" | undefined;
  /**
   * Media kind picked by the user (see KIND_PRESETS). Selects the profile, CRF, preset and
   * audio recipe; explicit profileOverride / crfOverride / presetOverride still win.
   * "music" produces an audio-only output (also from a video source: audio is extracted).
   */
  kind?: MediaKind | undefined;
  /** Audio recipe override (e.g. AUDIO_RECIPES.flac). Overrides the kind's audio recipe. */
  audioOverride?: AudioRecipe | undefined;
  /**
   * Keep only subtitle tracks in these languages (any ISO 639 spelling). Tracks without a
   * language tag are kept. Undefined = keep every subtitle track.
   */
  subtitleLanguages?: readonly string[] | undefined;
  /** Drop audio and subtitle tracks whose title marks them as commentary. */
  dropCommentary?: boolean | undefined;
  /** Audio tracks in these languages go first (in this order); the first becomes default. */
  audioLanguageOrder?: readonly string[] | undefined;
  /** false = 8-bit output pixel format. Default true (10-bit). */
  tenBit?: boolean | undefined;
}

/** Audio part of a plan: transcode recipe and, for audio-only outputs, the muxer/extension. */
export interface AudioPlan {
  /** ffmpeg encoder name (libopus, flac, aac, libmp3lame). */
  codec: string;
  bitrateKbps?: number | undefined;
  /** Codec name ffprobe reports for the output (opus, flac, aac, mp3). */
  outputCodec: string;
  /** ffmpeg muxer for audio-only outputs (-f). Absent for video plans. */
  muxer?: string | undefined;
  /** Output extension without dot for audio-only outputs. */
  ext?: string | undefined;
}

/** One output audio track, in output order (see EncodePlan.audioStreams). */
export interface AudioSelection {
  /** Source stream index. */
  sourceIndex: number;
  /**
   * "default" marks this output track as the default one; "clear" removes the default flag
   * the source track had (another track was made default). Absent = leave as in the source.
   */
  disposition?: "default" | "clear" | undefined;
}

export interface EncodePlan {
  sourceFile: string;
  /** Final output path (inside Prestron-Encoded/). */
  outputFile: string;
  /** Temporary path during encoding — renamed to outputFile on success. */
  partFile: string;
  videoAction: VideoAction;
  profile: Profile;
  reasons: string[];
  warnings: string[];
  fpsModeFlag: "-fps_mode" | "-vsync";
  fpsModeValue: "passthrough";
  brandingEnabled: boolean;
  estimatedOutputDir: string;
  /** Per-subtitle-stream decisions (copy / convert to srt / drop). Absent = copy all (`-map 0:s?`). */
  subtitleActions?: SubtitleAction[] | undefined;
  /** Source streams that cannot be carried into Matroska and are omitted. */
  droppedStreams?: DroppedStream[] | undefined;
  /** Non-primary video-typed streams (cover art, extra video) copied verbatim. */
  copyVideoStreams?: CopyVideoStream[] | undefined;
  /** Extra video-encoder args (colour signalling for HDR), inserted after the codec args. */
  extraVideoArgs?: string[] | undefined;
  /** Metadata tags the source already has — branding must not overwrite them. */
  brandingSkipTags?: BrandingTag[] | undefined;
  /** Number of subtitle streams the output is expected to contain. */
  expectedSubtitleCount?: number | undefined;
  /** Number of attachment streams (fonts etc.) the output is expected to contain. */
  expectedAttachmentCount?: number | undefined;
  /** Media kind the plan was built for (journaled so resume restores it). */
  kind?: MediaKind | undefined;
  /** "audio" for audio-only outputs; absent or "video" otherwise. */
  mediaClass?: "video" | "audio" | undefined;
  /**
   * Audio transcode recipe. Present for every audio-only plan and for video plans whose kind
   * re-encodes audio; absent means audio streams are copied.
   */
  audio?: AudioPlan | undefined;
  /**
   * Explicit audio track selection/order for video plans (language order, commentary
   * dropped). Absent = every audio track in source order (`-map 0:a?`).
   */
  audioStreams?: AudioSelection[] | undefined;
  /** Number of audio streams the output is expected to contain (video plans). */
  expectedAudioCount?: number | undefined;
  /**
   * Audio-only plans: copy tags from the source's first audio stream instead of the
   * container (Ogg/Opus/Vorbis sources keep their tags on the stream).
   */
  tagsFromAudioStream?: boolean | undefined;
}

export type BrandingTag = "comment" | "encoding_tool";

export interface SubtitleAction {
  /** Source stream index. */
  sourceIndex: number;
  codec: string;
  action: "copy" | "convert" | "drop";
  /** Output subtitle codec for `convert` (e.g. "srt"). */
  outputCodec?: string | undefined;
}

export interface DroppedStream {
  index: number;
  type: "subtitle" | "video" | "other";
  codec: string;
  reason: string;
}

export interface CopyVideoStream {
  index: number;
  /** Keep `-disposition attached_pic` on the copied stream. */
  attachedPic: boolean;
}

// ---------------------------------------------------------------------------
// Source codecs that are already compressed efficiently
// ---------------------------------------------------------------------------

const COPY_CODECS = new Set(["hevc", "h265", "av1", "vp9"]);

/** Text subtitle codecs that Matroska cannot store as-is; converted to SRT. */
const SUBTITLE_CONVERT_TO_SRT = new Set([
  "mov_text",
  "tx3g",
  "text",
  "microdvd",
  "subviewer",
  "subviewer1",
  "sami",
  "realtext",
  "jacosub",
  "stl",
  "mpl2",
  "pjs",
  "vplayer",
]);

/** Subtitle codecs that cannot be muxed into Matroska at all; dropped with a warning. */
const SUBTITLE_UNSUPPORTED_IN_MKV = new Set([
  "dvb_teletext",
  "dvb_subtitle",
  "arib_caption",
  "eia_608",
  "xsub",
  "unknown",
]);

/** User choices that remove subtitle tracks (kind options). */
export interface SubtitleFilter {
  /** Keep only these languages (untagged tracks are kept). */
  languages?: readonly string[] | undefined;
  /** Drop tracks titled as commentary. */
  dropCommentary?: boolean | undefined;
}

/** Decide what to do with each subtitle stream for a Matroska output. */
export function planSubtitles(
  mediaInfo: MediaInfo,
  filter: SubtitleFilter = {},
): {
  actions: SubtitleAction[];
  dropped: DroppedStream[];
  warnings: string[];
  /** Tracks removed by the user's filter (for plan reasons). */
  filtered: string[];
} {
  const actions: SubtitleAction[] = [];
  const dropped: DroppedStream[] = [];
  const warnings: string[] = [];
  const filtered: string[] = [];
  const langs = filter.languages && filter.languages.length > 0 ? filter.languages : undefined;
  for (const sub of mediaInfo.subtitles) {
    const codec = sub.codec.toLowerCase();
    const label = `#${String(sub.index)}${sub.language ? ` (${sub.language})` : ""}`;
    if (filter.dropCommentary && isCommentaryTitle(sub.title)) {
      actions.push({ sourceIndex: sub.index, codec: sub.codec, action: "drop" });
      filtered.push(`Subtitle ${label} dropped: commentary track`);
    } else if (
      langs &&
      normalizeLanguage(sub.language) !== null &&
      !languageMatches(sub.language, langs)
    ) {
      // Untagged / "und" tracks are kept: their language is unknown.
      actions.push({ sourceIndex: sub.index, codec: sub.codec, action: "drop" });
      filtered.push(`Subtitle ${label} dropped: not in ${langs.join(", ")}`);
    } else if (SUBTITLE_UNSUPPORTED_IN_MKV.has(codec)) {
      const reason = `subtitle codec '${sub.codec}' cannot be stored in Matroska`;
      actions.push({ sourceIndex: sub.index, codec: sub.codec, action: "drop" });
      dropped.push({ index: sub.index, type: "subtitle", codec: sub.codec, reason });
      warnings.push(
        `Dropping subtitle stream #${String(sub.index)}${sub.language ? ` (${sub.language})` : ""}: ${reason}.`,
      );
    } else {
      actions.push(keepOrConvert(sub.index, sub.codec, codec, warnings));
    }
  }
  return { actions, dropped, warnings, filtered };
}

function keepOrConvert(
  index: number,
  rawCodec: string,
  codec: string,
  warnings: string[],
): SubtitleAction {
  if (SUBTITLE_CONVERT_TO_SRT.has(codec)) {
    warnings.push(
      `Subtitle stream #${String(index)} (${rawCodec}) will be converted to SRT (styling may be lost).`,
    );
    return { sourceIndex: index, codec: rawCodec, action: "convert", outputCodec: "srt" };
  }
  return { sourceIndex: index, codec: rawCodec, action: "copy" };
}

/** User choices that reorder or remove audio tracks (kind options). */
export interface AudioFilter {
  /**
   * Non-commentary tracks in these languages first, in order; the first output track
   * becomes the default.
   */
  languageOrder?: readonly string[] | undefined;
  /** Drop tracks titled as commentary. */
  dropCommentary?: boolean | undefined;
}

/**
 * Select and order the audio tracks of a video file. Returns undefined when the result
 * is the source as-is (every track, source order, dispositions untouched), so plans keep
 * the plain `-map 0:a?`. Never drops every track: if the filter would, all are kept.
 */
export function planAudioStreams(
  mediaInfo: MediaInfo,
  filter: AudioFilter = {},
): { streams: AudioSelection[] | undefined; reasons: string[]; warnings: string[] } {
  const reasons: string[] = [];
  const warnings: string[] = [];
  const all = mediaInfo.audio;
  if (all.length === 0) return { streams: undefined, reasons, warnings };
  const label = (a: (typeof all)[number]): string =>
    `#${String(a.index)}${a.language ? ` (${a.language})` : ""}`;

  let kept = all;
  if (filter.dropCommentary) {
    const rest = all.filter((a) => !isCommentaryTitle(a.title));
    if (rest.length === 0) {
      warnings.push("Every audio track is titled as commentary; keeping them all.");
    } else {
      for (const a of all) {
        if (!rest.includes(a)) reasons.push(`Audio ${label(a)} dropped: commentary track`);
      }
      kept = rest;
    }
  }

  const order = filter.languageOrder ?? [];
  let ordered = kept;
  let makeDefault: (typeof all)[number] | undefined;
  if (order.length > 0) {
    const first: typeof all = [];
    for (const lang of order) {
      for (const a of kept) {
        // Commentary tracks are never promoted (they stay where they were).
        if (
          !first.includes(a) &&
          !isCommentaryTitle(a.title) &&
          languageMatches(a.language, [lang])
        )
          first.push(a);
      }
    }
    if (first.length === 0) {
      reasons.push(`No audio track in ${order.join(", ")}; audio order unchanged`);
    } else {
      ordered = [...first, ...kept.filter((a) => !first.includes(a))];
      makeDefault = first[0];
      if (makeDefault) reasons.push(`Audio ${label(makeDefault)} first and default`);
    }
  }

  const unchanged =
    ordered.length === all.length &&
    ordered.every((a, i) => a === all[i]) &&
    (makeDefault === undefined || makeDefault.isDefault);
  if (unchanged) return { streams: undefined, reasons, warnings };

  const streams: AudioSelection[] = ordered.map((a) => {
    if (makeDefault !== undefined) {
      if (a === makeDefault) return { sourceIndex: a.index, disposition: "default" };
      if (a.isDefault) return { sourceIndex: a.index, disposition: "clear" };
    }
    return { sourceIndex: a.index };
  });
  return { streams, reasons, warnings };
}

/**
 * Pick the pixel format family matching the source chroma subsampling: 10-bit by default,
 * 8-bit when `tenBit` is false.
 */
export function chooseOutputPixFmt(srcPixFmt: string, tenBit = true): Profile["pixFmt"] {
  const f = srcPixFmt.toLowerCase();
  const family =
    f.includes("444") || f.startsWith("gbr") ? "444" : f.includes("422") ? "422" : "420";
  return `yuv${family}p${tenBit ? "10le" : ""}`;
}

/**
 * Assert that `file` resolves to a location strictly inside `dir`.
 * @throws Error when the path escapes the directory (path traversal guard).
 */
export function assertInsideDir(dir: string, file: string): void {
  const rel = relative(resolve(dir), resolve(file));
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Refusing output path outside the output directory: ${file}`);
  }
}

/**
 * Make output file names unique across a batch. Plans whose `outputFile`
 * collides (case-insensitively) get a short hash of their source path appended
 * to the file stem; every colliding plan is renamed so the result does not
 * depend on ordering. Returns new plan objects; inputs are not mutated.
 */
export function disambiguateOutputs<T extends EncodePlan>(plans: T[]): T[] {
  const keyOf = (p: EncodePlan): string => p.outputFile.toLowerCase();
  const counts = new Map<string, number>();
  for (const p of plans) counts.set(keyOf(p), (counts.get(keyOf(p)) ?? 0) + 1);

  const used = new Set<string>();
  const out = plans.map((p) => {
    if ((counts.get(keyOf(p)) ?? 0) < 2) return p;
    const hash = createHash("sha1").update(resolve(p.sourceFile)).digest("hex").slice(0, 6);
    const dir = dirname(p.outputFile);
    const name = p.outputFile.slice(dir.length + 1);
    let candidate = join(dir, appendToStem(name, ` [${hash}]`));
    for (let i = 2; used.has(candidate.toLowerCase()); i++) {
      candidate = join(dir, appendToStem(name, ` [${hash}-${String(i)}]`));
    }
    used.add(candidate.toLowerCase());
    return { ...p, outputFile: candidate, partFile: `${candidate}.part` };
  });
  return out;
}

const LOSSY_AUDIO = new Set([
  "mp3",
  "aac",
  "opus",
  "vorbis",
  "wmav1",
  "wmav2",
  "wmapro",
  "ac3",
  "eac3",
  "amr_nb",
  "amr_wb",
]);

const AUDIO_OUTPUTS: Record<string, { outputCodec: string; muxer: string; ext: string }> = {
  libopus: { outputCodec: "opus", muxer: "opus", ext: "opus" },
  flac: { outputCodec: "flac", muxer: "flac", ext: "flac" },
  aac: { outputCodec: "aac", muxer: "ipod", ext: "m4a" },
  libmp3lame: { outputCodec: "mp3", muxer: "mp3", ext: "mp3" },
};

/** Build an AudioPlan for an audio-only output; copy/unknown recipes fall back to Opus. */
export function resolveAudioOutput(
  recipe: { codec: string; bitrateKbps?: number | undefined } | undefined,
): {
  plan: AudioPlan;
  fellBack: boolean;
} {
  const out = recipe ? AUDIO_OUTPUTS[recipe.codec] : undefined;
  if (!recipe || !out) {
    const d = AUDIO_RECIPES.opus;
    return {
      plan: {
        codec: d.codec,
        bitrateKbps: d.bitrateKbps,
        outputCodec: "opus",
        muxer: "opus",
        ext: "opus",
      },
      fellBack: recipe !== undefined,
    };
  }
  return {
    plan: {
      codec: recipe.codec,
      ...(recipe.bitrateKbps !== undefined ? { bitrateKbps: recipe.bitrateKbps } : {}),
      ...out,
    },
    fellBack: false,
  };
}

function buildAudioPlan(
  mediaInfo: MediaInfo,
  caps: FfmpegCapabilities,
  options: PlanOptions | undefined,
): EncodePlan {
  const reasons: string[] = [];
  const warnings: string[] = [];
  const kind: MediaKind = options?.kind ?? "music";
  const kp = KIND_PRESETS[kind];
  const wanted =
    options?.audioOverride ?? (kp.mediaClass === "audio" ? kp.audio : AUDIO_RECIPES.opus);
  const { plan: audio, fellBack } = resolveAudioOutput(wanted);
  if (fellBack) {
    warnings.push(
      `Audio recipe '${wanted?.codec ?? ""}' cannot start an audio-only output; using Opus.`,
    );
  }
  if (kp.mediaClass !== "audio" && !options?.audioOverride) {
    warnings.push(
      `Source has no video; ${kp.label} needs video, so the audio is encoded as ${audio.outputCodec}.`,
    );
  }
  if (mediaInfo.mediaClass !== "audio") {
    reasons.push("Source has a video stream; extracting the audio track only.");
  }
  reasons.push(
    `Audio output: ${audio.codec}${audio.bitrateKbps ? ` ${String(audio.bitrateKbps)} kbps` : ""} (.${audio.ext ?? ""})`,
  );

  const srcCodec = mediaInfo.audio[0]?.codec.toLowerCase() ?? "unknown";
  const srcLossy = LOSSY_AUDIO.has(srcCodec);
  if (srcLossy && audio.codec === "flac") {
    warnings.push(
      `Source audio is lossy (${srcCodec}); FLAC will not improve quality and the file will grow.`,
    );
  } else if (srcLossy && srcCodec === audio.outputCodec) {
    warnings.push(
      `Source audio is already ${srcCodec}; re-encoding lossy to lossy loses quality (consider skipping).`,
    );
  }
  if (mediaInfo.audio.length > 1) {
    warnings.push("Source has several audio streams; only the first is kept.");
  }

  const sourceHasCover = (mediaInfo.coverArt ?? []).length > 0;
  // ffmpeg's Ogg/Opus muxer rejects attached-picture streams, so Opus outputs carry no cover.
  const opusNoCover = audio.codec === "libopus";
  const hasCover = options?.coverArt !== "drop" && sourceHasCover && !opusNoCover;
  if (sourceHasCover && opusNoCover && options?.coverArt !== "drop") {
    warnings.push(
      "Opus output cannot embed cover art with ffmpeg; the cover is dropped (choose FLAC, AAC or MP3 to keep it).",
    );
  }
  const copyVideoStreams: CopyVideoStream[] = hasCover
    ? [{ index: (mediaInfo.coverArt ?? [])[0]?.index ?? 0, attachedPic: true }]
    : [];

  const srcTags = Object.keys(mediaInfo.tags).map((k) => k.toLowerCase());
  const brandingSkipTags: BrandingTag[] = [];
  if (srcTags.includes("comment")) brandingSkipTags.push("comment");
  if (srcTags.includes("encoding_tool")) brandingSkipTags.push("encoding_tool");

  const outputDir = join(dirname(mediaInfo.path), "Prestron-Encoded");
  const outputName = buildOutputName({
    mediaInfo,
    episode: null,
    template: options?.namingTemplate ?? kp.namingTemplate,
    ext: audio.ext,
    audio: true,
  });
  const outputFile = join(outputDir, outputName);
  const partFile = `${outputFile}.part`;
  assertInsideDir(outputDir, outputFile);
  assertInsideDir(outputDir, partFile);

  return {
    sourceFile: mediaInfo.path,
    outputFile,
    partFile,
    videoAction: "none",
    profile: { ...PROFILES.conservative },
    reasons,
    warnings,
    fpsModeFlag: caps.fpsModeFlag,
    fpsModeValue: caps.fpsModeValue,
    brandingEnabled: options?.brandingEnabled ?? true,
    estimatedOutputDir: outputDir,
    copyVideoStreams,
    brandingSkipTags,
    expectedSubtitleCount: 0,
    expectedAttachmentCount: 0,
    kind,
    mediaClass: "audio",
    audio,
    ...(mediaInfo.tagsOnAudioStream ? { tagsFromAudioStream: true } : {}),
  };
}

// ---------------------------------------------------------------------------
// Plan builder
// ---------------------------------------------------------------------------

/**
 * Build an encode plan.
 *
 * @param mediaInfo - probed source metadata
 * @param classification - classifier output
 * @param caps - FFmpeg capability detection result
 * @param options - user overrides
 */
export function buildPlan(
  mediaInfo: MediaInfo,
  classification: ClassificationResult,
  caps: FfmpegCapabilities,
  options?: PlanOptions,
): EncodePlan {
  if (
    mediaInfo.mediaClass === "audio" ||
    (options?.kind !== undefined && KIND_PRESETS[options.kind].mediaClass === "audio")
  ) {
    return buildAudioPlan(mediaInfo, caps, options);
  }

  const reasons: string[] = [];
  const warnings: string[] = [];
  const kindPreset = options?.kind ? KIND_PRESETS[options.kind] : undefined;

  // --- Resolve profile ---
  let profileName: Exclude<ProfileName, "auto">;

  const override = options?.profileOverride;
  if (override && override !== "auto") {
    profileName = override;
    reasons.push(`Profile overridden by user: ${override}`);
  } else if (kindPreset?.profileId && kindPreset.profileId in PROFILES) {
    profileName = kindPreset.profileId as Exclude<ProfileName, "auto">;
    reasons.push(`Media kind ${kindPreset.label} — using ${profileName} profile`);
  } else if (classification.confidence < 0.6 || classification.kind === "unknown") {
    profileName = "conservative";
    reasons.push(
      `Low classification confidence (${classification.confidence.toFixed(2)}) — using conservative profile`,
    );
  } else {
    const kindMap: Record<string, Exclude<ProfileName, "auto">> = {
      movie: "movie",
      series: "series",
      anime: "anime",
    };
    profileName = kindMap[classification.kind] ?? "conservative";
    reasons.push(
      `Classified as ${classification.kind} (confidence ${classification.confidence.toFixed(2)}) — using ${profileName} profile`,
    );
  }

  // Clone the profile so overrides never mutate the global PROFILES object
  let profile: Profile = { ...PROFILES[profileName] };
  if (kindPreset && !(override && override !== "auto")) {
    if (kindPreset.crf !== undefined) profile = { ...profile, crf: kindPreset.crf };
    if (kindPreset.preset !== undefined) {
      profile = { ...profile, preset: kindPreset.preset as Profile["preset"] };
    }
  }

  if (options?.crfOverride !== undefined) {
    const crf = options.crfOverride;
    if (Number.isInteger(crf) && crf >= 0 && crf <= 51) {
      profile = { ...profile, crf };
      reasons.push(`CRF overridden to ${String(crf)}`);
    } else {
      warnings.push(
        `Invalid CRF override '${String(crf)}' (must be an integer 0-51) ignored; using ${String(profile.crf)}`,
      );
    }
  }
  if (options?.presetOverride !== undefined) {
    const preset = (PRESETS as readonly string[]).find((p) => p === options.presetOverride);
    if (preset) {
      profile = { ...profile, preset: preset as Profile["preset"] };
      reasons.push(`Preset overridden to ${preset}`);
    } else {
      warnings.push(
        `Unknown preset '${options.presetOverride}' ignored; using '${profile.preset}'`,
      );
    }
  }

  // Keep the source chroma family (4:2:2 / 4:4:4) instead of silently downsampling
  const tenBit = options?.tenBit !== false;
  const pixFmt = chooseOutputPixFmt(mediaInfo.video.pixFmt, tenBit);
  let pixFmtWarning: string | undefined;
  if (pixFmt !== profile.pixFmt) {
    profile = { ...profile, pixFmt };
    if (!pixFmt.startsWith("yuv420")) {
      pixFmtWarning =
        `Source chroma is ${pixFmt.includes("444") ? "4:4:4" : "4:2:2"} — keeping it (${pixFmt}); ` +
        "output may not play on hardware decoders that only support 4:2:0.";
    }
  }
  if (!tenBit) reasons.push(`8-bit output (${pixFmt})`);

  // --- Video action ---
  let videoAction: VideoAction = "encode";
  const sourceCodec = mediaInfo.video.codec.toLowerCase();
  if (COPY_CODECS.has(sourceCodec) && !options?.force) {
    videoAction = "copy";
    reasons.push(
      `Source video codec is ${mediaInfo.video.codec.toUpperCase()} — copying video stream (pass --force to re-encode)`,
    );
  }

  if (pixFmtWarning && videoAction === "encode") warnings.push(pixFmtWarning);

  // --- HDR / Dolby Vision ---
  const video = mediaInfo.video;
  let extraVideoArgs: string[] | undefined;
  if (video.isDolbyVision) {
    const dvp = video.doviProfile;
    if (dvp === 5) {
      if (videoAction === "encode") {
        videoAction = "copy";
        reasons.push(
          "Dolby Vision profile 5 has no HDR10 base layer — re-encoding would produce wrong colours; copying video stream",
        );
      }
      warnings.push(
        "Dolby Vision profile 5 source: video is copied unchanged (no HDR10/SDR fallback exists for re-encoding).",
      );
    } else if (videoAction === "encode") {
      warnings.push(
        `Dolby Vision${dvp !== undefined ? ` profile ${String(dvp)}` : ""} source: libx265 DROPS the Dolby Vision RPU/enhancement layer. ` +
          "The output will play as HDR10 (base layer) only" +
          (dvp === 7 ? "; profile 7 dual-layer enhancement data is lost." : ".") +
          " Use copy (do not re-encode) to keep Dolby Vision.",
      );
    }
  }
  if (video.isHdr10Plus && videoAction === "encode") {
    warnings.push(
      "HDR10+ dynamic metadata detected: it is not preserved by the x265 encode (static HDR10 metadata only).",
    );
  }
  if (videoAction === "encode" && video.isHdr) {
    const hdrParams: string[] = [];
    if (video.colorTransfer === "smpte2084") {
      hdrParams.push("hdr10=1", "hdr10-opt=1", "repeat-headers=1");
      if (video.masteringDisplay) hdrParams.push(`master-display=${video.masteringDisplay}`);
      if (video.maxCll) hdrParams.push(`max-cll=${video.maxCll}`);
    }
    if (hdrParams.length > 0) {
      const base = profile.x265Params ? `${profile.x265Params}:` : "";
      profile = { ...profile, x265Params: base + hdrParams.join(":") };
    }
    const colorArgs: string[] = [];
    if (video.colorPrimaries) colorArgs.push("-color_primaries", video.colorPrimaries);
    if (video.colorTransfer) colorArgs.push("-color_trc", video.colorTransfer);
    if (video.colorSpace) colorArgs.push("-colorspace", video.colorSpace);
    if (colorArgs.length > 0) extraVideoArgs = colorArgs;
    if (video.colorTransfer !== "smpte2084") {
      warnings.push(
        `HDR source (${video.hdrFormat ?? "unknown transfer"}): colour tags are passed to the encoder, ` +
          "but no HDR10 static metadata is generated for this transfer.",
      );
    } else if (!video.masteringDisplay) {
      warnings.push(
        "HDR10 source has no mastering-display metadata; output will carry colour signalling only (no master-display/max-cll).",
      );
    } else {
      reasons.push(
        `HDR10 static metadata re-injected (master-display${video.maxCll ? ", max-cll" : ""})`,
      );
    }
  }

  if (video.isVfr) {
    warnings.push("Variable frame rate (VFR) source: using passthrough timestamps.");
  }
  if (video.fieldOrder === "interlaced" && videoAction === "encode") {
    warnings.push(
      "Interlaced source: video is re-encoded as-is (not deinterlaced); expect combing artifacts on progressive displays.",
    );
  }
  if (video.rotation && video.rotation % 360 !== 0 && videoAction === "encode") {
    warnings.push(
      `Source has a ${String(video.rotation)} degree rotation flag; ffmpeg applies it while encoding (output dimensions may be swapped).`,
    );
  }
  if (videoAction === "encode" && video.bpp > 0) {
    const ratio = lookupCompressionRatio(video.codec, video.bpp, profile.name, profile.crf);
    if (ratio.likelyRatio >= 1) {
      warnings.push(
        "Estimated output is not smaller than the source (already efficiently compressed); consider skipping this file.",
      );
    }
  }

  // --- Streams: subtitles, cover art, extra video ---
  const subPlan = planSubtitles(mediaInfo, {
    languages: options?.subtitleLanguages,
    dropCommentary: options?.dropCommentary,
  });
  warnings.push(...subPlan.warnings);
  reasons.push(...subPlan.filtered);
  const audioSel = planAudioStreams(mediaInfo, {
    languageOrder: options?.audioLanguageOrder,
    dropCommentary: options?.dropCommentary,
  });
  reasons.push(...audioSel.reasons);
  warnings.push(...audioSel.warnings);
  const droppedStreams: DroppedStream[] = [...subPlan.dropped];
  const copyVideoStreams: CopyVideoStream[] = [
    ...(options?.coverArt === "drop" ? [] : (mediaInfo.coverArt ?? [])).map((c) => ({
      index: c.index,
      attachedPic: true,
    })),
    ...(mediaInfo.extraVideoStreams ?? []).map((v) => ({ index: v.index, attachedPic: false })),
  ];
  if ((mediaInfo.extraVideoStreams ?? []).length > 0) {
    warnings.push(
      `${String(mediaInfo.extraVideoStreams?.length)} additional video stream(s) will be copied without re-encoding.`,
    );
  }

  const srcTags = Object.keys(mediaInfo.tags).map((k) => k.toLowerCase());
  const brandingSkipTags: BrandingTag[] = [];
  if (srcTags.includes("comment")) brandingSkipTags.push("comment");
  if (srcTags.includes("encoding_tool")) brandingSkipTags.push("encoding_tool");

  // Propagate reasons from classifier
  reasons.push(...classification.reasons);

  // --- Output paths ---
  // Encoded files go in Prestron-Encoded/ inside the source file's own parent folder.
  const sourceDir = dirname(mediaInfo.path);
  const outputDir = join(sourceDir, "Prestron-Encoded");
  const outputName = buildOutputName({
    mediaInfo,
    episode: options?.episode,
    template:
      options?.namingTemplate ??
      (options?.kind === "musicVideo" ? kindPreset?.namingTemplate : undefined),
    outputVideoCodec: videoAction === "encode" ? "hevc" : undefined,
  });
  const outputFile = join(outputDir, outputName);
  const partFile = `${outputFile}.part`;
  assertInsideDir(outputDir, outputFile);
  assertInsideDir(outputDir, partFile);

  // Audio re-encode recipe (e.g. music videos asking for AAC); "copy"/absent keeps `-c:a copy`.
  const wantedAudio = options?.audioOverride ?? kindPreset?.audio;
  let audioPlan: AudioPlan | undefined;
  if (wantedAudio && wantedAudio.codec !== "copy") {
    const resolved = resolveAudioOutput(wantedAudio);
    if (!resolved.fellBack) {
      audioPlan = {
        codec: resolved.plan.codec,
        outputCodec: resolved.plan.outputCodec,
        ...(resolved.plan.bitrateKbps !== undefined
          ? { bitrateKbps: resolved.plan.bitrateKbps }
          : {}),
      };
      reasons.push(
        `Audio re-encoded to ${wantedAudio.codec}${wantedAudio.bitrateKbps ? ` ${String(wantedAudio.bitrateKbps)} kbps` : ""}`,
      );
    }
  }

  return {
    sourceFile: mediaInfo.path,
    outputFile,
    partFile,
    videoAction,
    profile,
    reasons,
    warnings,
    fpsModeFlag: caps.fpsModeFlag,
    fpsModeValue: caps.fpsModeValue,
    brandingEnabled: options?.brandingEnabled ?? true,
    estimatedOutputDir: outputDir,
    subtitleActions: subPlan.actions,
    droppedStreams,
    copyVideoStreams,
    ...(extraVideoArgs ? { extraVideoArgs } : {}),
    brandingSkipTags,
    expectedSubtitleCount: subPlan.actions.filter((a) => a.action !== "drop").length,
    // Fonts etc. stay attachments; copied cover art becomes an extra video track in Matroska.
    expectedAttachmentCount: mediaInfo.attachmentCount,
    ...(options?.kind ? { kind: options.kind } : {}),
    ...(audioPlan ? { audio: audioPlan } : {}),
    ...(audioSel.streams ? { audioStreams: audioSel.streams } : {}),
    expectedAudioCount: audioSel.streams?.length ?? mediaInfo.audio.length,
  };
}
