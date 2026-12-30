/**
 * Shared fixtures for UI component tests: a realistic MediaInfo, BatchFile
 * builders and a real EncodePlan built by the policy engine.
 */
import type { MediaInfo } from "../../src/core/probe/index.js";
import type { BatchFile, BatchState } from "../../src/ui/hooks/useBatch.js";
import type { FfmpegCapabilities } from "../../src/core/ffmpeg/capabilities.js";
import { classify } from "../../src/core/classifier/index.js";
import { buildPlan, type EncodePlan } from "../../src/core/policy/planBuilder.js";

export const CAPS: FfmpegCapabilities = {
  version: { major: 7, minor: 1, patch: 0, raw: "7.1" },
  hasLibx265: true,
  fpsModeFlag: "-fps_mode",
  fpsModeValue: "passthrough",
};

export function mediaInfo(over: Partial<MediaInfo> = {}): MediaInfo {
  return {
    path: "/media/Show/Show.S01E01.mkv",
    container: "matroska",
    durationSecs: 3600,
    sizeBytes: 1024 * 1024 * 1024,
    bitrateKbps: 2275,
    overallBitrateKbps: 2275,
    video: {
      codec: "h264",
      profile: "High",
      level: 41,
      pixFmt: "yuv420p",
      bitDepth: 8,
      width: 1920,
      height: 1080,
      fps: 24,
      avgFps: 24,
      isVfr: false,
      fieldOrder: "progressive",
      colorRange: "tv",
      colorSpace: "bt709",
      colorTransfer: "bt709",
      colorPrimaries: "bt709",
      isHdr: false,
      isDolbyVision: false,
      bitrateKbps: 2000,
      isBitrateDerived: false,
      bpp: 0.04,
    },
    audio: [
      {
        index: 1,
        codec: "aac",
        channels: 2,
        channelLayout: "stereo",
        sampleRateHz: 48000,
        bitrateKbps: 192,
        language: "eng",
        title: "English Stereo",
        isDefault: true,
        isForced: false,
      },
    ],
    subtitles: [],
    attachments: [],
    attachmentCount: 0,
    chapterCount: 0,
    chapters: [],
    tags: {},
    nonVideoSizeBytes: 86400000 + 1024,
    ...over,
  };
}

export function planFor(path: string, info: MediaInfo = mediaInfo()): EncodePlan {
  const parts = path.split("/");
  const classification = classify({
    filePath: path,
    parentDirName: parts[parts.length - 2] ?? "",
    parsedEpisode: null,
    mediaInfo: info,
  });
  return buildPlan({ ...info, path }, classification, CAPS);
}

export function batchFile(path: string, over: Partial<BatchFile> = {}): BatchFile {
  const info = mediaInfo({ path });
  return {
    path,
    sourceSizeBytes: 1024 * 1024 * 1024,
    sourceMtimeMs: 0,
    mediaInfo: info,
    episode: null,
    plan: planFor(path, info),
    phase: "pending",
    progress: null,
    outputSizeBytes: null,
    error: null,
    ...over,
  };
}

export function batchState(files: BatchFile[], over: Partial<BatchState> = {}): BatchState {
  return {
    phase: "ready",
    rootDir: "/media/Show",
    files,
    activeFileIndex: -1,
    error: null,
    hasUnfinishedBatch: false,
    recoveryMessages: [],
    ...over,
  };
}
