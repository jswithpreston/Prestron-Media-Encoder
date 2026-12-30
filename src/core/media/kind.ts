/**
 * Media kind contract shared by core, CLI and UI.
 * Core agent owns the implementations; CLI/UI consume only these exports.
 */
export const MEDIA_KINDS = ["anime", "series", "movie", "music", "musicVideo"] as const;
export type MediaKind = (typeof MEDIA_KINDS)[number];

/** Audio recipe names a kind option can select (same names as `--audio`). */
export type KindAudioChoice = "opus" | "flac" | "aac" | "mp3" | "copy";

/**
 * What a kind option changes. Every field is optional; options are merged in
 * the preset's option order (see resolveKindOptions), later options win.
 */
export interface KindOptionEffect {
  readonly crf?: number;
  /** x265 preset name (one of PRESETS). */
  readonly preset?: string;
  /** Audio recipe; "copy" keeps the source audio untouched (video kinds only). */
  readonly audio?: KindAudioChoice;
  /**
   * Keep only subtitle tracks in these languages (ISO 639-1 or 639-2, e.g. "en" or "eng").
   * Tracks without a language tag are kept (their language is unknown).
   */
  readonly subtitleLanguages?: readonly string[];
  /** Drop audio and subtitle tracks whose title marks them as commentary. */
  readonly dropCommentary?: boolean;
  /**
   * Put audio tracks in these languages first, in this order; the first track becomes the
   * default. Tracks in other languages follow in their source order.
   */
  readonly audioLanguageOrder?: readonly string[];
  /** false = 8-bit output (wider hardware support, more banding). Default 10-bit. */
  readonly tenBit?: boolean;
  /** Cover art: keep (default) or drop. */
  readonly coverArt?: "copy" | "drop";
  /** Output naming template; may contain "/" to create folders inside Prestron-Encoded. */
  readonly namingTemplate?: string;
}

/** A toggleable suggestion shown in the picker and selectable with `--option <id>`. */
export interface KindOption {
  /** Stable id (lower-case, dashes), unique within its kind. */
  readonly id: string;
  /** Human label shown in the picker and `prestron kinds`. */
  readonly label: string;
  /** Options in the same group are mutually exclusive (e.g. two CRF alternatives). */
  readonly group?: string;
  readonly apply: KindOptionEffect;
}

export interface KindPreset {
  readonly kind: MediaKind;
  readonly label: string;
  readonly description: string;
  /** Profile id from PROFILES to use for video kinds; undefined for audio-only. */
  readonly profileId?: string;
  readonly crf?: number;
  readonly preset?: string;
  /** Audio codec/bitrate recipe for audio kinds (e.g. libopus 160k, flac). */
  readonly audio?: { codec: string; bitrateKbps?: number };
  /** "audio" presets produce audio-only outputs (no video stream). Absent = "video". */
  readonly mediaClass?: "video" | "audio";
  readonly namingTemplate: string;
  /** Informational notes about what the preset already does (not toggleable). */
  readonly notes: readonly string[];
  /** Toggleable suggestions; each one changes the plan. */
  readonly options: readonly KindOption[];
}

export function isMediaKind(v: string): v is MediaKind {
  return (MEDIA_KINDS as readonly string[]).includes(v);
}
