/**
 * Media kind contract shared by core, CLI and UI.
 * Core agent owns the implementations; CLI/UI consume only these exports.
 */
export const MEDIA_KINDS = ["anime", "series", "movie", "music", "musicVideo"] as const;
export type MediaKind = (typeof MEDIA_KINDS)[number];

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
  /** Short human tips shown as suggestion options in the picker. */
  readonly suggestions: readonly string[];
}

export function isMediaKind(v: string): v is MediaKind {
  return (MEDIA_KINDS as readonly string[]).includes(v);
}
