/** Shared MediaInfo fixtures for plan / option tests. */
import type { MediaInfo } from "../../src/core/probe/index.js";

export function audioStream(
  index: number,
  language: string | undefined,
  extra: Record<string, unknown> = {},
) {
  return {
    index,
    codec: "aac",
    channels: 2,
    language,
    isDefault: false,
    isForced: false,
    ...extra,
  };
}
export function subtitleStream(
  index: number,
  language: string | undefined,
  extra: Record<string, unknown> = {},
) {
  return {
    index,
    codec: "ass",
    formatType: "text",
    language,
    isDefault: false,
    isForced: false,
    ...extra,
  };
}

/** Anime-style source: eng default, jpn, commentary; subs eng/jpn/fre/untagged/commentary. */
export function animeInfo(): MediaInfo {
  return {
    path: "/media/anime/Show - 01.mkv",
    container: "matroska",
    durationSecs: 1400,
    sizeBytes: 1_000_000_000,
    overallBitrateKbps: 6000,
    bitrateKbps: 6000,
    video: {
      codec: "h264",
      pixFmt: "yuv420p",
      bitDepth: 8,
      width: 1920,
      height: 1080,
      fps: 23.976,
      avgFps: 23.976,
      isVfr: false,
      fieldOrder: "progressive",
      isHdr: false,
      isDolbyVision: false,
      bitrateKbps: 5000,
      isBitrateDerived: false,
      bpp: 0,
    },
    audio: [
      audioStream(1, "eng", { isDefault: true }),
      audioStream(2, "jpn"),
      audioStream(3, "eng", { title: "Director's Commentary" }),
    ],
    subtitles: [
      subtitleStream(4, "eng", { isDefault: true }),
      subtitleStream(5, "jpn"),
      subtitleStream(6, "fre"),
      subtitleStream(7, undefined),
      subtitleStream(8, "eng", { title: "Commentary" }),
    ],
    attachments: [],
    attachmentCount: 0,
    chapterCount: 0,
    chapters: [],
    tags: {},
    nonVideoSizeBytes: 100_000_000,
  } as unknown as MediaInfo;
}
