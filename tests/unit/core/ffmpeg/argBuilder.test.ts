import { describe, it, expect } from "vitest";
import { buildArgs } from "../../../../src/core/ffmpeg/argBuilder.js";
import type { EncodePlan } from "../../../../src/core/policy/planBuilder.js";
import type { FfmpegCapabilities } from "../../../../src/core/ffmpeg/capabilities.js";
import { PROFILES } from "../../../../src/core/policy/profiles.js";

const caps7: FfmpegCapabilities = {
  version: { major: 7, minor: 0, patch: 0, raw: "7.0" },
  hasLibx265: true,
  fpsModeFlag: "-fps_mode",
  fpsModeValue: "passthrough",
};

const caps44: FfmpegCapabilities = {
  ...caps7,
  version: { major: 4, minor: 4, patch: 2, raw: "4.4.2" },
  fpsModeFlag: "-vsync",
};

function makePlan(overrides: Partial<EncodePlan> = {}): EncodePlan {
  return {
    sourceFile: "/media/shows/Show.S01E01.mkv",
    outputFile: "/media/shows/Prestron-Encoded/Show.S01E01.mkv",
    partFile: "/media/shows/Prestron-Encoded/Show.S01E01.mkv.part",
    videoAction: "encode",
    profile: { ...PROFILES.series },
    reasons: [],
    warnings: [],
    fpsModeFlag: "-fps_mode",
    fpsModeValue: "passthrough",
    brandingEnabled: true,
    estimatedOutputDir: "/media/shows/Prestron-Encoded",
    ...overrides,
  };
}

describe("buildArgs — structure", () => {
  it("starts with -hide_banner -nostdin -nostats -loglevel warning -n", () => {
    const args = buildArgs(makePlan(), caps7);
    expect(args.slice(0, 6)).toEqual([
      "-hide_banner",
      "-nostdin",
      "-nostats",
      "-loglevel",
      "warning",
      "-n",
    ]);
  });

  it("contains -i <sourceFile>", () => {
    const args = buildArgs(makePlan(), caps7);
    const iIdx = args.indexOf("-i");
    expect(iIdx).toBeGreaterThan(-1);
    expect(args[iIdx + 1]).toBe("/media/shows/Show.S01E01.mkv");
  });

  it("maps explicitly: real video, optional audio/subs/attachments (no blanket -map 0)", () => {
    const args = buildArgs(makePlan(), caps7);
    const maps = args.flatMap((a, i) => (a === "-map" ? [args[i + 1]] : []));
    expect(maps).toEqual(["0:V:0", "0:a?", "0:s?", "0:t?"]);
    expect(args).not.toContain("-0:d");
  });

  it("restricts inputs to the file protocol and uses an absolute path", () => {
    const args = buildArgs(makePlan({ sourceFile: "rel/Show.mkv" }), caps7);
    const wl = args.indexOf("-protocol_whitelist");
    expect(args[wl + 1]).toBe("file");
    expect(wl).toBeLessThan(args.indexOf("-i"));
    expect(args[args.indexOf("-i") + 1]?.startsWith("/")).toBe(true);
  });

  it("contains -map_chapters 0 and -map_metadata 0", () => {
    const args = buildArgs(makePlan(), caps7);
    expect(args).toContain("-map_chapters");
    expect(args).toContain("-map_metadata");
  });

  it("contains per-type copy flags (-c:a -c:s -c:t copy)", () => {
    const args = buildArgs(makePlan(), caps7);
    // Non-video streams always default to copy
    expect(args).toContain("-c:a");
    expect(args[args.indexOf("-c:a") + 1]).toBe("copy");
    expect(args).toContain("-c:s");
    expect(args[args.indexOf("-c:s") + 1]).toBe("copy");
    expect(args).toContain("-c:t");
    expect(args[args.indexOf("-c:t") + 1]).toBe("copy");
    // No bare -c flag
    expect(args).not.toContain("-c");
  });

  it("emits exactly one -c:v:0 (encode action → libx265)", () => {
    const args = buildArgs(makePlan({ videoAction: "encode" }), caps7);
    const cvOccurrences = args.filter((a) => a === "-c:v:0");
    expect(cvOccurrences).toHaveLength(1);
    expect(args[args.indexOf("-c:v:0") + 1]).toBe("libx265");
    expect(args).not.toContain("-c:v");
  });

  it("emits exactly one -c:v:0 (copy action → copy)", () => {
    const args = buildArgs(makePlan({ videoAction: "copy" }), caps7);
    const cvOccurrences = args.filter((a) => a === "-c:v:0");
    expect(cvOccurrences).toHaveLength(1);
    expect(args[args.indexOf("-c:v:0") + 1]).toBe("copy");
    expect(args).not.toContain("libx265");
  });

  it("encode action overrides video to libx265 while keeping other streams copy", () => {
    const args = buildArgs(makePlan({ videoAction: "encode" }), caps7);
    // The single -c:v:0 is the video encode override
    expect(args[args.indexOf("-c:v:0") + 1]).toBe("libx265");
    // Audio/subtitle/attachment remain copy
    expect(args[args.indexOf("-c:a") + 1]).toBe("copy");
    expect(args[args.indexOf("-c:s") + 1]).toBe("copy");
    expect(args[args.indexOf("-c:t") + 1]).toBe("copy");
  });

  it("ends with -f matroska <partFile>", () => {
    const args = buildArgs(makePlan(), caps7);
    expect(args[args.length - 3]).toBe("-f");
    expect(args[args.length - 2]).toBe("matroska");
    expect(args[args.length - 1]).toBe("/media/shows/Prestron-Encoded/Show.S01E01.mkv.part");
  });
});

describe("buildArgs — encode action", () => {
  it("encode action includes -c:v libx265", () => {
    const args = buildArgs(makePlan({ videoAction: "encode" }), caps7);
    // The last -c:v wins (video encode override after per-type copy defaults)
    const lastCvIdx = args.lastIndexOf("-c:v:0");
    expect(lastCvIdx).toBeGreaterThan(-1);
    expect(args[lastCvIdx + 1]).toBe("libx265");
  });

  it("encode action includes -crf N", () => {
    const args = buildArgs(makePlan({ videoAction: "encode" }), caps7);
    const idx = args.indexOf("-crf");
    expect(idx).toBeGreaterThan(-1);
    expect(args[idx + 1]).toBe("22"); // series CRF
  });

  it("encode action includes -preset medium", () => {
    const args = buildArgs(makePlan({ videoAction: "encode" }), caps7);
    const idx = args.indexOf("-preset");
    expect(args[idx + 1]).toBe("medium");
  });

  it("encode action includes -pix_fmt yuv420p10le", () => {
    const args = buildArgs(makePlan({ videoAction: "encode" }), caps7);
    const idx = args.indexOf("-pix_fmt");
    expect(args[idx + 1]).toBe("yuv420p10le");
  });

  it("encode action includes -fps_mode passthrough for FFmpeg 7", () => {
    const plan = makePlan({ videoAction: "encode", fpsModeFlag: "-fps_mode" });
    const args = buildArgs(plan, caps7);
    expect(args).toContain("-fps_mode");
    expect(args).toContain("passthrough");
  });

  it("encode action includes -vsync passthrough for FFmpeg 4.4", () => {
    const plan = makePlan({ videoAction: "encode", fpsModeFlag: "-vsync" });
    const args = buildArgs(plan, caps44);
    expect(args).toContain("-vsync");
    expect(args).toContain("passthrough");
    expect(args).not.toContain("-fps_mode");
  });
});

describe("buildArgs — x265-params", () => {
  it("includes -x265-params when profile has x265Params", () => {
    const plan = makePlan({
      videoAction: "encode",
      profile: { ...PROFILES.anime },
    });
    const args = buildArgs(plan, caps7);
    const idx = args.indexOf("-x265-params");
    expect(idx).toBeGreaterThan(-1);
    expect(args[idx + 1]).toContain("aq-mode=3");
  });

  it("omits -x265-params when profile has no x265Params (series)", () => {
    const plan = makePlan({
      videoAction: "encode",
      profile: { ...PROFILES.series },
    });
    const args = buildArgs(plan, caps7);
    expect(args).not.toContain("-x265-params");
  });
});

describe("buildArgs — copy action", () => {
  it("copy action keeps all streams as copy (-c:a -c:s -c:t -c:v copy)", () => {
    const args = buildArgs(makePlan({ videoAction: "copy" }), caps7);
    expect(args[args.indexOf("-c:v:0") + 1]).toBe("copy");
    expect(args[args.indexOf("-c:a") + 1]).toBe("copy");
    expect(args[args.indexOf("-c:s") + 1]).toBe("copy");
    expect(args[args.indexOf("-c:t") + 1]).toBe("copy");
    expect(args).not.toContain("libx265");
  });

  it("copy action does NOT include -fps_mode or -vsync", () => {
    const args = buildArgs(makePlan({ videoAction: "copy" }), caps7);
    expect(args).not.toContain("-fps_mode");
    expect(args).not.toContain("-vsync");
  });
});

describe("buildArgs — branding", () => {
  it("branding enabled includes -metadata comment=Encoded by PrestonCash", () => {
    const args = buildArgs(makePlan({ brandingEnabled: true }), caps7);
    expect(args).toContain("-metadata");
    expect(args).toContain("comment=Encoded by PrestonCash");
    expect(args).toContain("encoding_tool=Encoded by PrestonCash");
  });

  it("branding disabled omits branding metadata", () => {
    const args = buildArgs(makePlan({ brandingEnabled: false }), caps7);
    expect(args).not.toContain("comment=Encoded by PrestonCash");
  });
});

describe("buildArgs — path safety", () => {
  it("source path with spaces is a single array element", () => {
    const plan = makePlan({
      sourceFile: "/media/my shows/Show Episode 01.mkv",
      partFile: "/media/my shows/Prestron-Encoded/Show Episode 01.mkv.part",
    });
    const args = buildArgs(plan, caps7);
    const iIdx = args.indexOf("-i");
    // Path with spaces must be one element, not split
    expect(args[iIdx + 1]).toBe("/media/my shows/Show Episode 01.mkv");
  });

  it("no argument element contains an embedded newline", () => {
    const args = buildArgs(makePlan(), caps7);
    for (const arg of args) {
      expect(arg).not.toContain("\n");
    }
  });
});

describe("buildArgs — cover art and extra video (CORE-H1)", () => {
  it("maps cover art explicitly, copies it and keeps attached_pic disposition", () => {
    const args = buildArgs(
      makePlan({
        copyVideoStreams: [
          { index: 3, attachedPic: true },
          { index: 4, attachedPic: false },
        ],
      }),
      caps7,
    );
    const maps = args.flatMap((a, i) => (a === "-map" ? [args[i + 1]] : []));
    expect(maps.slice(0, 3)).toEqual(["0:V:0", "0:3", "0:4"]);
    expect(args[args.indexOf("-c:v:0") + 1]).toBe("libx265");
    expect(args[args.indexOf("-c:v:1") + 1]).toBe("copy");
    expect(args[args.indexOf("-c:v:2") + 1]).toBe("copy");
    expect(args[args.indexOf("-disposition:v:1") + 1]).toBe("attached_pic");
    expect(args).not.toContain("-disposition:v:2");
    // the encoder is only applied to stream 0
    expect(args.filter((a) => a === "libx265")).toHaveLength(1);
  });
});

describe("buildArgs — subtitles (CORE-H2)", () => {
  it("converts mov_text to srt, copies others, drops unsupported ones", () => {
    const args = buildArgs(
      makePlan({
        subtitleActions: [
          { sourceIndex: 2, codec: "mov_text", action: "convert", outputCodec: "srt" },
          { sourceIndex: 3, codec: "dvb_teletext", action: "drop" },
          { sourceIndex: 4, codec: "ass", action: "copy" },
        ],
      }),
      caps7,
    );
    const maps = args.flatMap((a, i) => (a === "-map" ? [args[i + 1]] : []));
    expect(maps).toEqual(["0:V:0", "0:a?", "0:2", "0:4", "0:t?"]);
    expect(args[args.indexOf("-c:s:0") + 1]).toBe("srt");
    expect(args[args.indexOf("-c:s:1") + 1]).toBe("copy");
    expect(args).not.toContain("-c:s:2");
    expect(args).not.toContain("-c:s");
  });
});

describe("buildArgs — HDR extras", () => {
  it("emits extraVideoArgs after the encoder args", () => {
    const args = buildArgs(
      makePlan({ extraVideoArgs: ["-color_primaries", "bt2020", "-color_trc", "smpte2084"] }),
      caps7,
    );
    expect(args[args.indexOf("-color_primaries") + 1]).toBe("bt2020");
    expect(args[args.indexOf("-color_trc") + 1]).toBe("smpte2084");
  });
});

describe("buildArgs — branding does not overwrite source tags (UI-M11)", () => {
  it("skips tags the source already has", () => {
    const args = buildArgs(makePlan({ brandingSkipTags: ["comment"] }), caps7);
    expect(args.some((a) => a.startsWith("comment="))).toBe(false);
    expect(args).toContain("encoding_tool=Encoded by PrestonCash");
  });

  it("skips both when the source has both", () => {
    const args = buildArgs(makePlan({ brandingSkipTags: ["comment", "encoding_tool"] }), caps7);
    expect(args).not.toContain("-metadata");
  });
});
