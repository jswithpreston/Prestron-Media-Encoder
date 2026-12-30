import { describe, it, expect } from "vitest";
import { MEDIA_KINDS, isMediaKind } from "../../../../src/core/media/kind.js";
import {
  KIND_PRESETS,
  listKindPresets,
  resolveKindOptions,
} from "../../../../src/core/media/presets.js";
import { PROFILES } from "../../../../src/core/policy/profiles.js";
import { suggestKind, type SuggestFileInfo } from "../../../../src/core/media/suggest.js";
import type { MediaInfo } from "../../../../src/core/probe/index.js";

describe("KIND_PRESETS", () => {
  it("has a preset for every kind with matching kind field", () => {
    for (const k of MEDIA_KINDS) {
      expect(KIND_PRESETS[k].kind).toBe(k);
      expect(KIND_PRESETS[k].label.length).toBeGreaterThan(0);
      expect(KIND_PRESETS[k].options.length).toBeGreaterThan(0);
      // Every option is reachable from the picker's 1-9 keys and ids are unique per kind.
      expect(KIND_PRESETS[k].options.length).toBeLessThanOrEqual(9);
      const ids = KIND_PRESETS[k].options.map((o) => o.id);
      expect(new Set(ids).size).toBe(ids.length);
      for (const o of KIND_PRESETS[k].options) {
        expect(o.id).toMatch(/^[a-z0-9][a-z0-9-]*$/);
        expect(o.label.length).toBeGreaterThan(0);
        expect(Object.keys(o.apply).length).toBeGreaterThan(0);
      }
    }
    expect(listKindPresets().map((p) => p.kind)).toEqual([...MEDIA_KINDS]);
  });

  it("video kinds reference real profiles and sane crf", () => {
    for (const k of ["anime", "series", "movie", "musicVideo"] as const) {
      const p = KIND_PRESETS[k];
      expect(p.profileId && p.profileId in PROFILES).toBe(true);
      expect(p.crf).toBeGreaterThanOrEqual(16);
      expect(p.crf).toBeLessThanOrEqual(24);
    }
    expect(KIND_PRESETS.anime.preset).toBe("slower");
    expect(KIND_PRESETS.series.crf).toBe(22);
  });

  it("music is audio-only with an audio recipe and no video fields", () => {
    expect(KIND_PRESETS.music.mediaClass).toBe("audio");
    expect(KIND_PRESETS.music.audio?.codec).toBe("libopus");
    expect(KIND_PRESETS.music.profileId).toBeUndefined();
  });

  it("every option crf/preset is valid", () => {
    for (const p of listKindPresets()) {
      for (const o of p.options) {
        if (o.apply.crf !== undefined) {
          expect(o.apply.crf).toBeGreaterThanOrEqual(0);
          expect(o.apply.crf).toBeLessThanOrEqual(51);
        }
        if (o.apply.preset !== undefined) {
          expect(["medium", "slow", "slower", "veryslow", "fast"]).toContain(o.apply.preset);
        }
      }
    }
  });

  it("isMediaKind guards", () => {
    expect(isMediaKind("anime")).toBe(true);
    expect(isMediaKind("podcast")).toBe(false);
  });
});

describe("resolveKindOptions", () => {
  it("merges effects in preset order and reports unknown ids", () => {
    const r = resolveKindOptions("anime", ["no-commentary", "crf-17", "bogus", "subs-eng-jpn"]);
    expect(r.ids).toEqual(["crf-17", "subs-eng-jpn", "no-commentary"]);
    expect(r.unknown).toEqual(["bogus"]);
    expect(r.effect).toEqual({
      crf: 17,
      subtitleLanguages: ["eng", "jpn"],
      dropCommentary: true,
    });
  });

  it("keeps only the last id of a group", () => {
    const r = resolveKindOptions("anime", ["crf-17", "crf-22"]);
    expect(r.ids).toEqual(["crf-22"]);
    expect(r.effect.crf).toBe(22);
    expect(resolveKindOptions("music", ["audio-flac", "audio-mp3"]).effect.audio).toBe("mp3");
  });

  it("deduplicates and handles no ids", () => {
    expect(resolveKindOptions("movie", []).effect).toEqual({});
    expect(resolveKindOptions("movie", ["8bit", "8bit"]).ids).toEqual(["8bit"]);
  });
});

function f(path: string, extra: Partial<SuggestFileInfo> = {}): SuggestFileInfo {
  return { path, parentDir: path.slice(0, path.lastIndexOf("/")), ...extra };
}

describe("suggestKind", () => {
  it("returns every kind ranked, even for no files", () => {
    const r = suggestKind([]);
    expect(r).toHaveLength(MEDIA_KINDS.length);
    expect(r[0]?.kind).toBe("movie");
  });

  it("audio-only folder => music", () => {
    const r = suggestKind([f("/m/Album/01.flac"), f("/m/Album/02.flac"), f("/m/Album/cover.mp3")]);
    expect(r[0]?.kind).toBe("music");
    expect(r[0]?.reason).toMatch(/audio-only/);
  });

  it("uses mediaInfo.mediaClass when probed", () => {
    const mi = { mediaClass: "audio", tags: {}, audio: [], subtitles: [] } as unknown as MediaInfo;
    expect(suggestKind([f("/m/x.bin", { mediaInfo: mi })])[0]?.kind).toBe("music");
  });

  it("fansub [Group] + episode number => anime", () => {
    const r = suggestKind([
      f("/a/[SubsPlease] Frieren - 05 (1080p) [ABCD1234].mkv", {
        episode: { show: "Frieren", season: 1, episode: 5, isSpecial: false, raw: "x" },
      }),
    ]);
    expect(r[0]?.kind).toBe("anime");
  });

  it("CJK names with episodes => anime", () => {
    const r = suggestKind([
      f("/a/葬送のフリーレン S01E03.mkv", {
        episode: { show: "x", season: 1, episode: 3, isSpecial: false, raw: "x" },
      }),
    ]);
    expect(r[0]?.kind).toBe("anime");
  });

  it("SxxExx without anime signals => series", () => {
    const r = suggestKind([f("/tv/Show.Name.S02E04.mkv")]);
    expect(r[0]?.kind).toBe("series");
  });

  it("short video with artist tag => musicVideo", () => {
    const mi = {
      mediaClass: undefined,
      durationSecs: 215,
      tags: { ARTIST: "Band" },
      audio: [],
      subtitles: [],
    } as unknown as MediaInfo;
    const r = suggestKind([f("/v/Band - Song.mp4", { mediaInfo: mi })]);
    expect(r[0]?.kind).toBe("musicVideo");
  });

  it("Music Videos directory => musicVideo", () => {
    expect(suggestKind([f("/media/Music Videos/Band - Song.mkv")])[0]?.kind).toBe("musicVideo");
  });

  it("plain feature film => movie", () => {
    const r = suggestKind([f("/movies/Heat (1995).mkv")]);
    expect(r[0]?.kind).toBe("movie");
    expect(r[0]?.score).toBeGreaterThan(0);
  });

  it("scores are within 0-1 and sorted descending", () => {
    const r = suggestKind([f("/a/[G] Show - 01.mkv"), f("/a/x.flac")]);
    for (const s of r) {
      expect(s.score).toBeGreaterThanOrEqual(0);
      expect(s.score).toBeLessThanOrEqual(1);
    }
    expect([...r].sort((a, b) => b.score - a.score)).toEqual(r);
  });
});
