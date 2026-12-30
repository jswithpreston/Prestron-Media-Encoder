import { describe, it, expect, afterEach, vi } from "vitest";

import { DEFAULT_OPTIONS, normalizeOptions } from "../../../src/cli/batchOptions.js";
import { setActiveConfig, type PrestronConfig } from "../../../src/cli/config.js";
import {
  applyKindToOptions,
  getKindPreset,
  kindSettings,
  resolveAudioRecipe,
  scanOptionsForKind,
} from "../../../src/cli/kinds.js";
import {
  kindNote,
  rememberableFromFlags,
  resolveLayeredOptions,
} from "../../../src/cli/optionLayers.js";
import { resolveBinaries } from "../../../src/cli/binaries.js";
import { resolveFlowOptions } from "../../../src/cli/encode.js";
import { buildFilePlan } from "../../../src/cli/batchRunner.js";
import { serializeOptions } from "../../../src/cli/batchOptions.js";
import { createSqliteJournalStore } from "../../../src/core/jobs/sqliteJournalStore.js";
import type { MediaInfo } from "../../../src/core/probe/index.js";
import type { FfmpegCapabilities } from "../../../src/core/ffmpeg/capabilities.js";

afterEach(() => {
  setActiveConfig(null);
});

const CFG: PrestronConfig = {
  defaults: { crf: 24, preset: "fast", naming_template: "{title}.{ext}" },
  kinds: { anime: { crf: 19 }, music: { audio: "aac", audio_bitrate: 192 } },
};

describe("precedence: CLI > memory > config kinds > config defaults > preset > built-in", () => {
  it("built-in defaults when nothing is set", () => {
    const r = resolveLayeredOptions({ cli: {}, config: {} });
    expect(r.options).toEqual(DEFAULT_OPTIONS);
    expect(r.kindSource).toBeNull();
    expect(applyKindToOptions(r.options, {})).toEqual(DEFAULT_OPTIONS);
  });

  it("the kind preset fills unset values", () => {
    const o = applyKindToOptions(resolveLayeredOptions({ cli: { kind: "anime" } }).options, {});
    const p = getKindPreset("anime");
    expect(o).toMatchObject({ kind: "anime", crf: p.crf, preset: p.preset, profile: "anime" });
  });

  it("config [defaults] beats the preset; [kinds.<kind>] beats [defaults]", () => {
    const anime = applyKindToOptions(normalizeOptions({ kind: "anime" }), CFG);
    expect(anime.crf).toBe(19); // kinds.anime
    expect(anime.preset).toBe("fast"); // defaults
    expect(anime.namingTemplate).toBe("{title}.{ext}");
    const series = applyKindToOptions(normalizeOptions({ kind: "series" }), CFG);
    expect(series.crf).toBe(24); // defaults
    // No kind: only [defaults] applies.
    expect(applyKindToOptions(DEFAULT_OPTIONS, CFG)).toMatchObject({ crf: 24, preset: "fast" });
  });

  it("folder memory beats config; CLI flags beat memory", () => {
    const memory = { kind: "anime" as const, crf: 17 };
    const fromMemory = resolveLayeredOptions({ cli: {}, memory, config: CFG });
    expect(fromMemory.kindSource).toBe("memory");
    expect(applyKindToOptions(fromMemory.options, CFG)).toMatchObject({ kind: "anime", crf: 17 });

    const fromCli = resolveLayeredOptions({
      cli: { crf: "30", kind: "movie" },
      memory,
      config: CFG,
    });
    expect(fromCli.kindSource).toBe("cli");
    expect(fromCli.options).toMatchObject({ kind: "movie", crf: 30 });
  });

  it("config defaults.kind and defaults.branding sit below every user layer", () => {
    const cfg: PrestronConfig = { defaults: { kind: "series", branding: false } };
    const r = resolveLayeredOptions({ cli: {}, config: cfg });
    expect(r.options).toMatchObject({ kind: "series", branding: false });
    expect(r.kindSource).toBe("config");
    const mem = resolveLayeredOptions({ cli: {}, memory: { kind: "anime" }, config: cfg });
    expect(mem.options.kind).toBe("anime");
    const cli = resolveLayeredOptions({ cli: { branding: true }, config: cfg });
    expect(cli.options.branding).toBe(true);
  });

  it("an active batch keeps its stored options over memory and config kind", () => {
    const stored = normalizeOptions({ kind: "series", crf: "21" });
    const r = resolveLayeredOptions({
      cli: {},
      stored,
      storedActive: true,
      memory: { kind: "anime", crf: 17 },
      config: { defaults: { kind: "movie" } },
    });
    expect(r.options).toMatchObject({ kind: "series", crf: 21 });
    expect(r.kindSource).toBe("batch");

    const noKind = resolveLayeredOptions({
      cli: {},
      stored: DEFAULT_OPTIONS,
      storedActive: true,
      config: { defaults: { kind: "movie" } },
    });
    expect(noKind.options.kind).toBeNull();
  });

  it("memory beats the options of a finished batch", () => {
    const stored = normalizeOptions({ kind: "series", crf: "21" });
    const r = resolveLayeredOptions({
      cli: {},
      stored,
      storedActive: false,
      memory: { kind: "anime" },
    });
    expect(r.options).toMatchObject({ kind: "anime", crf: 21 });
    expect(r.kindSource).toBe("memory");
  });

  it("uses the active config when none is passed", () => {
    setActiveConfig({ defaults: { kind: "music" } });
    expect(resolveLayeredOptions({ cli: {} }).options.kind).toBe("music");
    expect(kindSettings("anime").crf).toBe(getKindPreset("anime").crf);
    setActiveConfig({ kinds: { anime: { crf: 16, profile: "conservative" } } });
    expect(kindSettings("anime")).toMatchObject({ crf: 16, profile: "conservative" });
  });
});

describe("rememberableFromFlags / kindNote", () => {
  it("keeps only typed planning flags", () => {
    expect(rememberableFromFlags({})).toEqual({});
    expect(
      rememberableFromFlags({ kind: "anime", crf: "18", force: true, overwrite: true }),
    ).toEqual({ kind: "anime", crf: 18 });
    expect(rememberableFromFlags({ branding: false, audio: "flac" })).toEqual({
      branding: false,
      audio: "flac",
    });
  });

  it("notes only remembered or configured kinds", () => {
    expect(kindNote("anime", "memory")).toContain("remembered kind anime");
    expect(kindNote("anime", "config")).toContain("config");
    expect(kindNote("anime", "cli")).toBeNull();
    expect(kindNote(null, "memory")).toBeNull();
  });
});

describe("audio recipe from options and config", () => {
  it("option > kinds.<kind> > defaults; bitrate from config for lossy codecs", () => {
    expect(resolveAudioRecipe({ audio: null, kind: "anime" }, {})).toBeUndefined();
    expect(resolveAudioRecipe({ audio: null, kind: "music" }, CFG)).toEqual({
      codec: "aac",
      bitrateKbps: 192,
    });
    expect(resolveAudioRecipe({ audio: "flac", kind: "music" }, CFG)).toEqual({ codec: "flac" });
    expect(resolveAudioRecipe({ audio: "copy", kind: null }, {})).toEqual({ codec: "copy" });
    expect(resolveAudioRecipe({ audio: null, kind: null }, { defaults: { audio: "mp3" } })).toEqual(
      {
        codec: "libmp3lame",
        bitrateKbps: 256,
      },
    );
  });

  it("reaches the plan (music + config audio = AAC 192k, config CRF for video)", () => {
    setActiveConfig({
      kinds: { music: { audio: "aac", audio_bitrate: 192 }, series: { crf: 26 } },
    });
    const caps = {
      version: { major: 7, minor: 0, patch: 0, raw: "7.0" },
      hasLibx265: true,
      fpsModeFlag: "-fps_mode",
      fpsModeValue: "passthrough",
    } as FfmpegCapabilities;
    const video = {
      path: "/media/Show.S01E01.mkv",
      container: "matroska",
      durationSecs: 1400,
      sizeBytes: 1_000_000_000,
      bitrateKbps: 5000,
      video: {
        codec: "h264",
        pixFmt: "yuv420p",
        bitDepth: 8,
        width: 1920,
        height: 1080,
        fps: 24,
        isVfr: false,
        isHdr: false,
        isDolbyVision: false,
      },
      audio: [{ index: 1, codec: "aac", channels: 2, isDefault: true, isForced: false }],
      subtitles: [],
      attachmentCount: 0,
      chapterCount: 0,
      tags: {},
    } as MediaInfo;
    const audio = {
      ...video,
      path: "/music/Band/01 Song.flac",
      container: "flac",
      durationSecs: 200,
      sizeBytes: 30_000_000,
      mediaClass: "audio",
      video: { ...video.video, codec: "none", width: 0, height: 0 },
      audio: [{ index: 0, codec: "flac", channels: 2, isDefault: true, isForced: false }],
      tags: { TITLE: "Song", ARTIST: "Band" },
    } as MediaInfo;

    const music = buildFilePlan(
      { path: audio.path, parentDir: "/music/Band", episode: null },
      audio,
      caps,
      normalizeOptions({ kind: "music" }),
      true,
    );
    expect(music.audio?.codec).toBe("aac");
    expect(music.audio?.bitrateKbps).toBe(192);

    const series = buildFilePlan(
      { path: video.path, parentDir: "/media", episode: null },
      video,
      caps,
      normalizeOptions({ kind: "series" }),
      true,
    );
    expect(series.profile.crf).toBe(26);
    const cli = buildFilePlan(
      { path: video.path, parentDir: "/media", episode: null },
      video,
      caps,
      normalizeOptions({ kind: "series", crf: "20" }),
      true,
    );
    expect(cli.profile.crf).toBe(20);
  });
});

describe("config [binaries] and [scan]", () => {
  it("binaries: flag > env > config > default", () => {
    const cfg: PrestronConfig = { binaries: { ffmpeg: "/cfg/ffmpeg", ffprobe: "/cfg/ffprobe" } };
    expect(resolveBinaries({}, {}, cfg)).toEqual({
      ffmpegPath: "/cfg/ffmpeg",
      ffprobePath: "/cfg/ffprobe",
    });
    expect(resolveBinaries({}, { PRESTRON_FFMPEG: "/env/ffmpeg" }, cfg).ffmpegPath).toBe(
      "/env/ffmpeg",
    );
    expect(
      resolveBinaries({ ffmpegPath: "/flag" }, { PRESTRON_FFMPEG: "/env" }, cfg).ffmpegPath,
    ).toBe("/flag");
  });

  it("scan.ignore_dirs reaches the scanner options", () => {
    expect(scanOptionsForKind("anime", {})).toEqual({ mediaClass: "video" });
    expect(scanOptionsForKind("music", { scan: { ignore_dirs: ["Extras"] } })).toEqual({
      mediaClass: "audio",
      extraIgnoreDirs: ["Extras"],
    });
  });
});

describe("resolveFlowOptions applies folder memory", () => {
  it("uses the remembered kind with a note, and flags override it", () => {
    const store = createSqliteJournalStore(":memory:");
    const note = vi.fn();
    const warn = vi.fn();
    const o = resolveFlowOptions(store, "/media", {}, warn, {
      memory: { kind: "anime", crf: 18 },
      note,
    });
    expect(o).toMatchObject({ kind: "anime", crf: 18 });
    expect(String(note.mock.calls[0]?.[0])).toContain("remembered kind anime");

    note.mockClear();
    const over = resolveFlowOptions(store, "/media", { kind: "movie" }, warn, {
      memory: { kind: "anime" },
      note,
    });
    expect(over.kind).toBe("movie");
    expect(note).not.toHaveBeenCalled();
    store.close();
  });

  it("an active batch wins over memory", () => {
    const store = createSqliteJournalStore(":memory:");
    store.createBatch({
      rootPath: "/media",
      createdAt: 1,
      status: "active",
      optionsJson: serializeOptions(normalizeOptions({ kind: "series" })),
    });
    const o = resolveFlowOptions(store, "/media", {}, vi.fn(), { memory: { kind: "anime" } });
    expect(o.kind).toBe("series");
    store.close();
  });
});
