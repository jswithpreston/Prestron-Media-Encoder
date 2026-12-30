/**
 * Per-kind encoding recipes. Pure data; the plan builder reads these when a
 * `kind` is passed in PlanOptions. Values are starting points tuned for
 * libx265 10-bit video and libopus / flac audio.
 */

import { MEDIA_KINDS, type KindPreset, type MediaKind } from "./kind.js";

const SERIES_TEMPLATE = "{title} - S{season:02}E{episode:02} [{height}p].{ext}";
const MOVIE_TEMPLATE = "{title} ({year}) [{height}p] [{video_codec}].{ext}";
const MUSIC_TEMPLATE = "{artist} - {title}.{ext}";
const MUSIC_VIDEO_TEMPLATE = "{artist} - {title} [{height}p].{ext}";

export const KIND_PRESETS: Record<MediaKind, KindPreset> = {
  anime: {
    kind: "anime",
    label: "Anime",
    description:
      "10-bit HEVC tuned for flat colour and fine line art; keeps dual audio, ASS subtitles, fonts and chapters.",
    profileId: "anime",
    crf: 20,
    preset: "slower",
    mediaClass: "video",
    namingTemplate: SERIES_TEMPLATE,
    suggestions: [
      "Keep every audio track (dual audio) and all ASS/SSA subtitles",
      "Fonts and chapters are carried over untouched",
      "Lower the CRF to 17-18 for archival quality, raise to 22 for smaller files",
    ],
  },
  series: {
    kind: "series",
    label: "TV series",
    description:
      "10-bit HEVC at a balanced quality for episodic content; audio and subtitles copied.",
    profileId: "series",
    crf: 22,
    preset: "medium",
    mediaClass: "video",
    namingTemplate: SERIES_TEMPLATE,
    suggestions: [
      "CRF 22 is a good size/quality balance for most episodes",
      "Use CRF 20 with the slow preset for a higher-quality library",
      "Subtitles and chapters are kept",
    ],
  },
  movie: {
    kind: "movie",
    label: "Movies",
    description:
      "10-bit HEVC at a high-quality setting; HDR10 metadata is preserved, Dolby Vision profile 5 is copied.",
    profileId: "movie",
    crf: 20,
    preset: "slow",
    mediaClass: "video",
    namingTemplate: MOVIE_TEMPLATE,
    suggestions: [
      "HDR10 static metadata is re-injected; Dolby Vision profile 5 sources are copied unchanged",
      "Dolby Vision enhancement layers are dropped on re-encode (HDR10 base layer only)",
      "Use CRF 18 for demanding grainy or dark films",
    ],
  },
  music: {
    kind: "music",
    label: "Music",
    description:
      "Audio only: Opus 160 kbps VBR (transparent for most listeners). Tags are kept; cover art is kept for FLAC/AAC/MP3 (ffmpeg cannot embed it in Opus).",
    mediaClass: "audio",
    audio: { codec: "libopus", bitrateKbps: 160 },
    namingTemplate: MUSIC_TEMPLATE,
    suggestions: [
      "Opus 160 kbps is transparent for nearly all music at a fraction of the size",
      "Choose FLAC to archive lossless sources, AAC (.m4a) for the widest device support",
      "Tags are preserved; cover art is kept with FLAC, AAC and MP3 outputs but not Opus",
    ],
  },
  musicVideo: {
    kind: "musicVideo",
    label: "Music videos",
    description: "10-bit HEVC at CRF 20 with the original audio copied untouched.",
    profileId: "conservative",
    crf: 20,
    preset: "medium",
    mediaClass: "video",
    audio: { codec: "copy" },
    namingTemplate: MUSIC_VIDEO_TEMPLATE,
    suggestions: [
      "Audio is copied so the soundtrack is never degraded",
      "Re-encode audio to AAC 256 kbps only when targeting devices that need it",
    ],
  },
};

/** Audio recipes selectable for audio output (also usable as an override for any kind). */
export interface AudioRecipe {
  /** ffmpeg encoder name. */
  codec: "libopus" | "flac" | "aac" | "libmp3lame" | "copy";
  bitrateKbps?: number | undefined;
}

export const AUDIO_RECIPES = {
  opus: { codec: "libopus", bitrateKbps: 160 },
  flac: { codec: "flac" },
  aac: { codec: "aac", bitrateKbps: 256 },
  mp3: { codec: "libmp3lame", bitrateKbps: 256 },
} as const satisfies Record<string, AudioRecipe>;

/** Presets in picker order. */
export function listKindPresets(): KindPreset[] {
  return MEDIA_KINDS.map((k) => KIND_PRESETS[k]);
}
