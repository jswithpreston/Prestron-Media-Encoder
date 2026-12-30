/**
 * Plan builder: stream selection from kind options (subtitle languages, commentary,
 * audio language order / default track, 8-bit) and the matching ffmpeg args.
 */
import { describe, it, expect } from "vitest";
import {
  buildPlan,
  chooseOutputPixFmt,
  planAudioStreams,
  planSubtitles,
} from "../../../../src/core/policy/planBuilder.js";
import { buildArgs, audioDispositionArgs } from "../../../../src/core/ffmpeg/argBuilder.js";
import { buildVerifyOptions } from "../../../../src/core/verify/index.js";
import {
  isCommentaryTitle,
  languageMatches,
  normalizeLanguage,
} from "../../../../src/core/media/languages.js";
import type { MediaInfo } from "../../../../src/core/probe/index.js";
import { animeInfo, audioStream as audio } from "../../../helpers/mediaFixtures.js";
import type { ClassificationResult } from "../../../../src/core/classifier/index.js";
import type { FfmpegCapabilities } from "../../../../src/core/ffmpeg/capabilities.js";

const caps: FfmpegCapabilities = {
  version: { major: 7, minor: 0, patch: 0, raw: "7.0" },
  hasLibx265: true,
  fpsModeFlag: "-fps_mode",
  fpsModeValue: "passthrough",
};
const cls: ClassificationResult = { kind: "anime", confidence: 0.9, reasons: [] };

describe("languages", () => {
  it("normalizes ISO 639-1/2B/2T and names", () => {
    expect(normalizeLanguage("en")).toBe("eng");
    expect(normalizeLanguage("ENG")).toBe("eng");
    expect(normalizeLanguage("fre")).toBe(normalizeLanguage("fra"));
    expect(normalizeLanguage("pt-BR")).toBe("por");
    expect(normalizeLanguage("und")).toBeNull();
    expect(normalizeLanguage(undefined)).toBeNull();
    expect(normalizeLanguage("")).toBeNull();
  });
  it("matches any spelling and never matches untagged", () => {
    expect(languageMatches("ja", ["jpn"])).toBe(true);
    expect(languageMatches("jpn", ["eng"])).toBe(false);
    expect(languageMatches(undefined, ["eng"])).toBe(false);
  });
  it("detects commentary titles", () => {
    expect(isCommentaryTitle("Director's Commentary")).toBe(true);
    expect(isCommentaryTitle("Commentary by the cast")).toBe(true);
    expect(isCommentaryTitle("English 5.1")).toBe(false);
    expect(isCommentaryTitle(undefined)).toBe(false);
  });
});

describe("planSubtitles filter", () => {
  it("keeps only the wanted languages (untagged kept)", () => {
    const r = planSubtitles(animeInfo(), { languages: ["eng", "jpn"] });
    expect(r.actions.map((a) => [a.sourceIndex, a.action])).toEqual([
      [4, "copy"],
      [5, "copy"],
      [6, "drop"],
      [7, "copy"],
      [8, "copy"],
    ]);
    expect(r.filtered.join(" ")).toContain("#6 (fre) dropped");
    expect(r.dropped).toEqual([]); // user choice, not an incompatibility
  });
  it("drops commentary tracks", () => {
    const r = planSubtitles(animeInfo(), { dropCommentary: true });
    expect(r.actions.find((a) => a.sourceIndex === 8)?.action).toBe("drop");
    expect(r.actions.filter((a) => a.action === "drop")).toHaveLength(1);
  });
  it("no filter keeps everything", () => {
    expect(planSubtitles(animeInfo()).actions.every((a) => a.action === "copy")).toBe(true);
  });
});

describe("planAudioStreams", () => {
  it("returns undefined when nothing changes", () => {
    expect(planAudioStreams(animeInfo()).streams).toBeUndefined();
    // eng is already first and default
    expect(planAudioStreams(animeInfo(), { languageOrder: ["eng"] }).streams).toBeUndefined();
  });
  it("puts the wanted language first and makes it default", () => {
    const r = planAudioStreams(animeInfo(), { languageOrder: ["jpn"] });
    expect(r.streams).toEqual([
      { sourceIndex: 2, disposition: "default" },
      { sourceIndex: 1, disposition: "clear" },
      { sourceIndex: 3 },
    ]);
    expect(r.reasons.join(" ")).toContain("#2 (jpn) first and default");
  });
  it("drops commentary audio", () => {
    const r = planAudioStreams(animeInfo(), { dropCommentary: true });
    expect(r.streams).toEqual([{ sourceIndex: 1 }, { sourceIndex: 2 }]);
  });
  it("never drops every track", () => {
    const info = animeInfo();
    info.audio = [audio(1, "eng", { title: "Commentary" })] as MediaInfo["audio"];
    const r = planAudioStreams(info, { dropCommentary: true });
    expect(r.streams).toBeUndefined();
    expect(r.warnings[0]).toMatch(/keeping them all/);
  });
  it("notes a missing language and leaves the order alone", () => {
    const r = planAudioStreams(animeInfo(), { languageOrder: ["kor"] });
    expect(r.streams).toBeUndefined();
    expect(r.reasons[0]).toMatch(/No audio track in kor/);
  });
});

describe("buildPlan + buildArgs with kind options", () => {
  it("maps the selected audio tracks in order with dispositions", () => {
    const plan = buildPlan(animeInfo(), cls, caps, {
      kind: "anime",
      audioLanguageOrder: ["jpn"],
      dropCommentary: true,
      subtitleLanguages: ["eng", "jpn"],
    });
    expect(plan.expectedAudioCount).toBe(2);
    expect(plan.expectedSubtitleCount).toBe(3); // eng, jpn, untagged (commentary + fre dropped)
    const args = buildArgs(plan, caps);
    expect(args).not.toContain("0:a?");
    const maps = args.flatMap((a, i) => (a === "-map" ? [args[i + 1]] : []));
    expect(maps).toEqual(["0:V:0", "0:2", "0:1", "0:4", "0:5", "0:7", "0:t?"]);
    expect(args.join(" ")).toContain("-disposition:a:0 default -disposition:a:1 0");

    const v = buildVerifyOptions(animeInfo(), plan);
    expect(v.sourceAudioCount).toBe(2);
    expect(v.sourceAudio?.map((a) => a.language)).toEqual(["jpn", "eng"]);
    expect(v.sourceSubtitleCount).toBe(3);
  });

  it("keeps -map 0:a? when the audio selection is unchanged", () => {
    const plan = buildPlan(animeInfo(), cls, caps, { kind: "anime" });
    expect(plan.audioStreams).toBeUndefined();
    expect(plan.expectedAudioCount).toBe(3);
    expect(buildArgs(plan, caps)).toContain("0:a?");
    expect(audioDispositionArgs(plan)).toEqual([]);
  });

  it("8-bit option switches the pixel format family", () => {
    const plan = buildPlan(animeInfo(), cls, caps, { kind: "anime", tenBit: false });
    expect(plan.profile.pixFmt).toBe("yuv420p");
    expect(plan.reasons.join(" ")).toContain("8-bit output");
    const args = buildArgs(plan, caps);
    expect(args[args.indexOf("-pix_fmt") + 1]).toBe("yuv420p");
    expect(buildPlan(animeInfo(), cls, caps, { kind: "anime" }).profile.pixFmt).toBe("yuv420p10le");
  });

  it("chooseOutputPixFmt keeps chroma in 8-bit too", () => {
    expect(chooseOutputPixFmt("yuv422p10le", false)).toBe("yuv422p");
    expect(chooseOutputPixFmt("gbrp", false)).toBe("yuv444p");
    expect(chooseOutputPixFmt("yuv420p", true)).toBe("yuv420p10le");
  });
});

describe("audio-only tags from the stream (Ogg sources)", () => {
  it("maps metadata from the audio stream when the probe says so", () => {
    const info = {
      ...animeInfo(),
      path: "/music/a.opus",
      mediaClass: "audio",
      audio: [audio(0, undefined)],
      subtitles: [],
      tags: { title: "Song" },
      tagsOnAudioStream: true,
    } as unknown as MediaInfo;
    const plan = buildPlan(info, cls, caps, { kind: "music" });
    expect(plan.tagsFromAudioStream).toBe(true);
    const args = buildArgs(plan, caps);
    expect(args[args.indexOf("-map_metadata") + 1]).toBe("0:s:a:0");
    const flac = buildPlan({ ...info, tagsOnAudioStream: undefined }, cls, caps, {
      kind: "music",
    });
    const a2 = buildArgs(flac, caps);
    expect(a2[a2.indexOf("-map_metadata") + 1]).toBe("0");
  });
});
