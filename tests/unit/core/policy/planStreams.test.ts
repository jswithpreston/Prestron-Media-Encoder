/**
 * Unit tests: plan builder stream/HDR/validation behaviour
 * (CORE-H1/H2/H3, CORE-M9, SEC-M2, UI-M11) using probe fixtures.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildPlan,
  assertInsideDir,
  disambiguateOutputs,
  chooseOutputPixFmt,
} from "../../../../src/core/policy/planBuilder.js";
import { PROFILES } from "../../../../src/core/policy/profiles.js";
import { buildArgs } from "../../../../src/core/ffmpeg/argBuilder.js";
import { probeFile, type MediaInfo } from "../../../../src/core/probe/index.js";
import type { ClassificationResult } from "../../../../src/core/classifier/index.js";
import type { FfmpegCapabilities } from "../../../../src/core/ffmpeg/capabilities.js";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "../../../fixtures/probes");

const caps: FfmpegCapabilities = {
  version: { major: 7, minor: 0, patch: 0, raw: "7.0" },
  hasLibx265: true,
  fpsModeFlag: "-fps_mode",
  fpsModeValue: "passthrough",
};
const cls: ClassificationResult = { kind: "series", confidence: 0.9, reasons: [] };

async function load(name: string, path = "/media/x/Show.S01E01.mkv"): Promise<MediaInfo> {
  const content = readFileSync(join(FIXTURES, name), "utf8");
  return probeFile(path, {
    run: () => Promise.resolve({ stdout: content, stderr: "", exitCode: 0 }),
  });
}

describe("buildPlan — cover art", () => {
  it("copies cover art and maps only the real video through the encoder", async () => {
    const info = await load("attached-pic.json", "/media/x/album.mp4");
    const plan = buildPlan(info, cls, caps, { force: true });
    expect(plan.copyVideoStreams).toEqual([{ index: 0, attachedPic: true }]);
    expect(plan.expectedAttachmentCount).toBe(0);
    const args = buildArgs(plan, caps);
    expect(args[args.indexOf("-c:v:1") + 1]).toBe("copy");
    expect(args[args.indexOf("-disposition:v:1") + 1]).toBe("attached_pic");
  });
});

describe("buildPlan — coverArt option", () => {
  it('"drop" omits cover art from the copied streams', async () => {
    const info = await load("attached-pic.json", "/media/x/album.mp4");
    const plan = buildPlan(info, cls, caps, { coverArt: "drop" });
    expect(plan.copyVideoStreams).toEqual([]);
  });
});

describe("buildPlan — subtitle compatibility (CORE-H2)", () => {
  it("converts mov_text to srt, drops dvb_teletext, copies subrip", async () => {
    const info = await load("mov-text-subs.json", "/media/x/tv.mp4");
    const plan = buildPlan(info, cls, caps);
    expect(plan.subtitleActions?.map((a) => a.action)).toEqual(["convert", "drop", "copy"]);
    expect(plan.subtitleActions?.[0]?.outputCodec).toBe("srt");
    expect(plan.droppedStreams).toHaveLength(1);
    expect(plan.droppedStreams?.[0]).toMatchObject({ index: 3, type: "subtitle" });
    expect(plan.expectedSubtitleCount).toBe(2);
    expect(plan.warnings.some((w) => w.includes("Dropping subtitle stream #3"))).toBe(true);
    expect(plan.warnings.some((w) => w.includes("converted to SRT"))).toBe(true);
    const args = buildArgs(plan, caps);
    expect(args[args.indexOf("-c:s:0") + 1]).toBe("srt");
    expect(args[args.indexOf("-c:s:1") + 1]).toBe("copy");
  });
});

describe("buildPlan — Dolby Vision / HDR (CORE-H3)", () => {
  it("DV profile 5 forces video copy even with --force", async () => {
    const info = await load("dv-profile5.json");
    const plan = buildPlan(info, cls, caps, { force: true });
    expect(plan.videoAction).toBe("copy");
    expect(plan.warnings.some((w) => w.includes("profile 5"))).toBe(true);
  });

  it("DV profile 8 re-encode gets a loud RPU-dropped warning", async () => {
    const info = await load("dolby-vision.json", "/media/x/Movie.mp4");
    const plan = buildPlan(info, cls, caps, { force: true });
    expect(plan.videoAction).toBe("encode");
    expect(plan.warnings.some((w) => w.includes("DROPS the Dolby Vision"))).toBe(true);
  });

  it("injects master-display / max-cll / hdr10-opt and colour args, warns on HDR10+", async () => {
    const info = await load("hdr10-mastered.json");
    const plan = buildPlan(info, cls, caps, { force: true });
    const params = plan.profile.x265Params ?? "";
    expect(params).toContain("hdr10-opt=1");
    expect(params).toContain("master-display=G(13250,34500)");
    expect(params).toContain("max-cll=1000,400");
    expect(plan.extraVideoArgs).toEqual([
      "-color_primaries",
      "bt2020",
      "-color_trc",
      "smpte2084",
      "-colorspace",
      "bt2020nc",
    ]);
    expect(plan.warnings.some((w) => w.includes("HDR10+"))).toBe(true);
    expect(plan.warnings.join(" ")).not.toContain("is preserved");
    const args = buildArgs(plan, caps);
    expect(args[args.indexOf("-color_trc") + 1]).toBe("smpte2084");
    // the shared PROFILES object is not mutated
    expect(PROFILES.series.x265Params).toBeUndefined();
  });
});

describe("buildPlan — validation (CORE-M9)", () => {
  it.each([Number.NaN, -1, 52, 99, 20.5, Infinity])("ignores invalid CRF %s", async (crf) => {
    const info = await load("h264-1080p-high.json");
    const plan = buildPlan(info, cls, caps, { crfOverride: crf });
    expect(plan.profile.crf).toBe(22);
    expect(plan.warnings.some((w) => w.includes("Invalid CRF"))).toBe(true);
  });

  it("accepts a valid CRF and preset", async () => {
    const info = await load("h264-1080p-high.json");
    const plan = buildPlan(info, cls, caps, { crfOverride: 0, presetOverride: "slow" });
    expect(plan.profile.crf).toBe(0);
    expect(plan.profile.preset).toBe("slow");
  });

  it("rejects unknown presets", async () => {
    const info = await load("h264-1080p-high.json");
    const plan = buildPlan(info, cls, caps, { presetOverride: "warp9" });
    expect(plan.profile.preset).toBe("medium");
    expect(plan.warnings.some((w) => w.includes("Unknown preset"))).toBe(true);
  });

  it("keeps the source chroma family", () => {
    expect(chooseOutputPixFmt("yuv422p")).toBe("yuv422p10le");
    expect(chooseOutputPixFmt("yuv444p10le")).toBe("yuv444p10le");
    expect(chooseOutputPixFmt("yuv420p")).toBe("yuv420p10le");
  });

  it("warns about 4:2:2 sources and uses yuv422p10le", async () => {
    const info = await load("h264-1080p-high.json");
    info.video.pixFmt = "yuv422p10le";
    const plan = buildPlan(info, cls, caps);
    expect(plan.profile.pixFmt).toBe("yuv422p10le");
    expect(plan.warnings.some((w) => w.includes("4:2:2"))).toBe(true);
  });

  it("warns for interlaced sources", async () => {
    const info = await load("mpeg2-interlaced.json");
    const plan = buildPlan(info, cls, caps);
    expect(plan.warnings.some((w) => w.includes("Interlaced"))).toBe(true);
  });
});

describe("buildPlan — branding (UI-M11)", () => {
  it("does not overwrite existing comment / encoding_tool tags", async () => {
    const info = await load("h264-1080p-high.json");
    info.tags = { COMMENT: "keep me", encoding_tool: "x" };
    const plan = buildPlan(info, cls, caps);
    expect(plan.brandingSkipTags).toEqual(["comment", "encoding_tool"]);
    expect(buildArgs(plan, caps)).not.toContain("-metadata");
  });
});

describe("output path safety (SEC-M2)", () => {
  it("assertInsideDir accepts children and rejects escapes", () => {
    expect(() => assertInsideDir("/out", "/out/a.mkv")).not.toThrow();
    expect(() => assertInsideDir("/out", "/out/../etc/passwd")).toThrow();
    expect(() => assertInsideDir("/out", "/out")).toThrow();
    expect(() => assertInsideDir("/out", "/other/a.mkv")).toThrow();
  });

  it("a hostile title tag cannot escape the output directory", async () => {
    const info = await load("h264-1080p-high.json");
    info.tags = { title: "../../../etc/passwd\u0000" };
    const plan = buildPlan(info, { ...cls, kind: "movie" }, caps);
    expect(() => assertInsideDir(plan.estimatedOutputDir, plan.outputFile)).not.toThrow();
    expect(plan.outputFile).not.toContain("\u0000");
  });
});

describe("disambiguateOutputs (CORE-H4)", () => {
  it("renames colliding outputs deterministically and leaves unique ones alone", async () => {
    const a = buildPlan(await load("h264-1080p-high.json", "/m/a/Show.S01E01.mkv"), cls, caps, {
      episode: { show: "Show", season: 1, episode: 1, isSpecial: false, raw: "" },
    });
    const b = buildPlan(await load("h264-1080p-high.json", "/m/a/Show.S01E01.v2.mkv"), cls, caps, {
      episode: { show: "Show", season: 1, episode: 1, isSpecial: false, raw: "" },
    });
    const c = buildPlan(await load("h264-1080p-high.json", "/m/b/Other.mkv"), cls, caps);
    expect(a.outputFile).toBe(b.outputFile);
    const [a2, b2, c2] = disambiguateOutputs([a, b, c]);
    expect(a2?.outputFile).not.toBe(b2?.outputFile);
    expect(a2?.outputFile).toMatch(/ \[[0-9a-f]{6}\]\.mkv$/);
    expect(a2?.partFile).toBe(`${a2?.outputFile ?? ""}.part`);
    expect(c2?.outputFile).toBe(c.outputFile);
    // order independent
    const [b3] = disambiguateOutputs([b, a, c]);
    expect(b3?.outputFile).toBe(b2?.outputFile);
  });
});
