/**
 * Per-kind encoding recipes. Pure data; the plan builder reads these when a
 * `kind` is passed in PlanOptions. Values are starting points tuned for
 * libx265 10-bit video and libopus / flac audio.
 */

import {
  MEDIA_KINDS,
  type KindOption,
  type KindOptionEffect,
  type KindPreset,
  type MediaKind,
} from "./kind.js";

const SERIES_TEMPLATE = "{title} - S{season:02}E{episode:02} [{height}p].{ext}";
const MOVIE_TEMPLATE = "{title} ({year}) [{height}p] [{video_codec}].{ext}";
const MUSIC_TEMPLATE = "{artist} - {title}.{ext}";
const MUSIC_VIDEO_TEMPLATE = "{artist} - {title} [{height}p].{ext}";

export const MUSIC_FOLDER_TEMPLATE = "{album_artist}/{album}/{track:02} - {title}.{ext}";
export const MUSIC_FOLDER_DISC_TEMPLATE =
  "{album_artist}/{album}/{disc}-{track:02} - {title}.{ext}";

/** Options shared by several video kinds. */
const NO_COMMENTARY: KindOption = {
  id: "no-commentary",
  label: "Drop commentary audio and subtitle tracks",
  apply: { dropCommentary: true },
};
const EIGHT_BIT: KindOption = {
  id: "8bit",
  label: "8-bit output (plays on older hardware decoders; more banding)",
  group: "bitdepth",
  apply: { tenBit: false },
};
const AUDIO_AAC: KindOption = {
  id: "audio-aac",
  label: "Re-encode audio to AAC 256 kbps (widest device support)",
  group: "audio",
  apply: { audio: "aac" },
};
const AUDIO_OPUS: KindOption = {
  id: "audio-opus",
  label: "Re-encode audio to Opus 160 kbps (smallest)",
  group: "audio",
  apply: { audio: "opus" },
};
const SUBS_ENG: KindOption = {
  id: "subs-eng",
  label: "Keep only English subtitles",
  group: "subs",
  apply: { subtitleLanguages: ["eng"] },
};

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
    notes: [
      "Every audio track (dual audio) and all ASS/SSA subtitles are kept",
      "Fonts and chapters are carried over untouched",
    ],
    options: [
      { id: "crf-17", label: "Archival quality: CRF 17", group: "crf", apply: { crf: 17 } },
      { id: "crf-22", label: "Smaller files: CRF 22", group: "crf", apply: { crf: 22 } },
      {
        id: "preset-medium",
        label: "Faster encode: x265 preset medium",
        group: "preset",
        apply: { preset: "medium" },
      },
      {
        id: "subs-eng-jpn",
        label: "Keep only English and Japanese subtitles",
        group: "subs",
        apply: { subtitleLanguages: ["eng", "jpn"] },
      },
      {
        id: "audio-jpn-first",
        label: "Japanese audio first (default track)",
        group: "audio-order",
        apply: { audioLanguageOrder: ["jpn"] },
      },
      {
        id: "audio-eng-first",
        label: "English dub first (default track)",
        group: "audio-order",
        apply: { audioLanguageOrder: ["eng"] },
      },
      NO_COMMENTARY,
      AUDIO_OPUS,
      EIGHT_BIT,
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
    notes: [
      "CRF 22 is a good size/quality balance for most episodes",
      "Subtitles and chapters are kept",
    ],
    options: [
      {
        id: "crf-20-slow",
        label: "Higher quality: CRF 20 with the slow preset",
        group: "crf",
        apply: { crf: 20, preset: "slow" },
      },
      { id: "crf-24", label: "Smaller files: CRF 24", group: "crf", apply: { crf: 24 } },
      SUBS_ENG,
      {
        id: "audio-eng-first",
        label: "English audio first (default track)",
        group: "audio-order",
        apply: { audioLanguageOrder: ["eng"] },
      },
      NO_COMMENTARY,
      AUDIO_AAC,
      EIGHT_BIT,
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
    notes: [
      "HDR10 static metadata is re-injected; Dolby Vision profile 5 sources are copied unchanged",
      "Dolby Vision enhancement layers are dropped on re-encode (HDR10 base layer only)",
    ],
    options: [
      {
        id: "crf-18",
        label: "Demanding grainy or dark films: CRF 18",
        group: "crf",
        apply: { crf: 18 },
      },
      { id: "crf-22", label: "Smaller files: CRF 22", group: "crf", apply: { crf: 22 } },
      {
        id: "preset-slower",
        label: "Better compression: x265 preset slower",
        group: "preset",
        apply: { preset: "slower" },
      },
      SUBS_ENG,
      {
        id: "audio-eng-first",
        label: "English audio first (default track)",
        group: "audio-order",
        apply: { audioLanguageOrder: ["eng"] },
      },
      NO_COMMENTARY,
      AUDIO_AAC,
      EIGHT_BIT,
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
    notes: [
      "Opus 160 kbps is transparent for nearly all music at a fraction of the size",
      "Tags (artist, album, track, disc, date, genre) are preserved",
    ],
    options: [
      {
        id: "audio-flac",
        label: "FLAC: archive lossless sources (keeps cover art)",
        group: "audio",
        apply: { audio: "flac" },
      },
      {
        id: "audio-aac",
        label: "AAC 256 kbps (.m4a): widest device support (keeps cover art)",
        group: "audio",
        apply: { audio: "aac" },
      },
      {
        id: "audio-mp3",
        label: "MP3 256 kbps: plays everywhere (keeps cover art)",
        group: "audio",
        apply: { audio: "mp3" },
      },
      { id: "no-cover", label: "Drop embedded cover art", apply: { coverArt: "drop" } },
      {
        id: "folders",
        label: "Artist/Album folders: {album_artist}/{album}/{track:02} - {title}",
        group: "layout",
        apply: { namingTemplate: MUSIC_FOLDER_TEMPLATE },
      },
      {
        id: "folders-disc",
        label: "Artist/Album folders with disc numbers: .../{disc}-{track:02} - {title}",
        group: "layout",
        apply: { namingTemplate: MUSIC_FOLDER_DISC_TEMPLATE },
      },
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
    notes: ["Audio is copied so the soundtrack is never degraded"],
    options: [
      {
        id: "crf-18",
        label: "Higher quality: CRF 18",
        group: "crf",
        apply: { crf: 18 },
      },
      { ...AUDIO_AAC, label: "Re-encode audio to AAC 256 kbps (for devices that need it)" },
      AUDIO_OPUS,
      EIGHT_BIT,
    ],
  },
};

/** The merged effect of a set of option ids for a kind. */
export interface ResolvedKindOptions {
  /** Merged effect, applied in the preset's option order (later options win). */
  effect: KindOptionEffect;
  /** Known ids, deduplicated, in preset order, one per group (the last one given wins). */
  ids: string[];
  /** Ids the kind does not offer. */
  unknown: string[];
}

/**
 * Resolve option ids for a kind. Pure. Within a group only the LAST id given is kept,
 * so `["crf-17", "crf-22"]` resolves to crf-22. Unknown ids are reported, not applied.
 */
export function resolveKindOptions(
  kind: MediaKind,
  ids: readonly string[],
  table: Record<MediaKind, KindPreset> = KIND_PRESETS,
): ResolvedKindOptions {
  const opts = table[kind].options;
  const unknown: string[] = [];
  const chosen = new Map<string, string>(); // group (or id) -> id
  for (const id of ids) {
    const o = opts.find((x) => x.id === id);
    if (!o) {
      if (!unknown.includes(id)) unknown.push(id);
      continue;
    }
    const key = o.group ?? `id:${o.id}`;
    chosen.delete(key); // re-insert so "last given" is what survives
    chosen.set(key, o.id);
  }
  const keep = new Set(chosen.values());
  const ordered = opts.filter((o) => keep.has(o.id));
  let effect: KindOptionEffect = {};
  for (const o of ordered) effect = { ...effect, ...o.apply };
  return { effect, ids: ordered.map((o) => o.id), unknown };
}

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
