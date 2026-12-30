import { describe, it, expect } from "vitest";
import {
  firstFrameFromProbe,
  formatUs,
  framecrcFirstPtsUs,
  keyframesFromProbe,
  parseSecsToUs,
  planSegments,
  seg0DurationUs,
  segmentDirFor,
  segmentFileName,
  segmentFingerprint,
  shouldSegment,
  targetTimes,
  RESUMABLE_AUTO_MIN_SECS,
} from "../../../../src/core/segments/plan.js";
import {
  buildConcatList,
  buildMuxArgs,
  buildSegmentArgs,
  muxAudioMapArgs,
} from "../../../../src/core/segments/args.js";
import { isSegmentDir } from "../../../../src/core/segments/cleanup.js";
import type { EncodePlan } from "../../../../src/core/policy/planBuilder.js";

const S = 1_000_000;

describe("time helpers", () => {
  it("formats microseconds exactly", () => {
    expect(formatUs(0)).toBe("0.000000");
    expect(formatUs(12_000_500)).toBe("12.000500");
    expect(formatUs(299_999_999)).toBe("299.999999");
    expect(formatUs(-5)).toBe("0.000000");
  });

  it("parses ffprobe start_time strings", () => {
    expect(parseSecsToUs("1.400000")).toBe(1_400_000);
    expect(parseSecsToUs("N/A")).toBe(0);
    expect(parseSecsToUs(undefined)).toBe(0);
  });

  it("targetTimes stops half a segment before the end", () => {
    expect(targetTimes(1000 * S, 300 * S)).toEqual([300 * S, 600 * S]);
    expect(targetTimes(1100 * S, 300 * S)).toEqual([300 * S, 600 * S, 900 * S]);
    expect(targetTimes(400 * S, 300 * S)).toEqual([]);
    expect(targetTimes(10 * S, 0)).toEqual([]);
  });
});

describe("keyframesFromProbe", () => {
  it("keeps keyframes only, floors to µs, subtracts the container start", () => {
    const json = {
      streams: [{ time_base: "1/90000" }],
      format: { start_time: "1.000000" },
      packets: [
        { pts: 90000, flags: "K__" }, // = start -> 0, dropped (not > 0)
        { pts: 117000, flags: "___" }, // non key
        { pts: 27090001, flags: "K__" }, // 301.000011111 s -> floor
        { pts: 27090001, flags: "K__" }, // duplicate
        { pts: "54090000", flags: "K_" }, // string pts accepted
      ],
    };
    expect(keyframesFromProbe(json)).toEqual([300_000_011, 600_000_000]);
  });

  it("is exact for large pts values", () => {
    const json = {
      streams: [{ time_base: "1/1000000000" }],
      packets: [{ pts: 9_000_000_000_123, flags: "K" }],
    };
    expect(keyframesFromProbe(json)).toEqual([9_000_000_000]);
  });

  it("returns nothing for malformed input", () => {
    expect(keyframesFromProbe(null)).toEqual([]);
    expect(keyframesFromProbe({ packets: [{ pts: 1, flags: "K" }] })).toEqual([]);
    expect(keyframesFromProbe({ streams: [{ time_base: "0/1" }], packets: [] })).toEqual([]);
  });
});

describe("planSegments", () => {
  it("picks the keyframe closest to each target", () => {
    const kf = [2, 298, 305, 590, 610, 899, 1100].map((s) => s * S);
    const segs = planSegments(kf, 1100 * S, 300 * S);
    expect(segs.map((s) => [s.startUs / S, s.endUs / S, s.last])).toEqual([
      [0, 298, false],
      [298, 590, false],
      [590, 899, false],
      [899, 1100, true],
    ]);
  });

  it("enforces the minimum gap and the tail margin", () => {
    // 1000 s file: candidates too close to the start, to each other and to the end
    const kf = [100, 320, 330, 960].map((s) => s * S);
    const segs = planSegments(kf, 1000 * S, 300 * S);
    expect(segs.map((s) => s.startUs / S)).toEqual([0, 320]);
    expect(segs.at(-1)?.endUs).toBe(1000 * S);
  });

  it("returns one segment when no candidate is usable", () => {
    expect(planSegments([], 1000 * S, 300 * S)).toHaveLength(1);
    expect(planSegments([5 * S], 1000 * S, 300 * S)).toHaveLength(1);
  });

  it("covers the whole file contiguously", () => {
    const kf = Array.from({ length: 700 }, (_, i) => (i + 1) * 10 * S);
    const segs = planSegments(kf, 7000 * S, 300 * S);
    expect(segs.length).toBeGreaterThan(20);
    for (let i = 1; i < segs.length; i++) {
      expect(segs[i]?.startUs).toBe(segs[i - 1]?.endUs);
    }
    expect(segs[0]?.startUs).toBe(0);
    expect(segs.at(-1)?.endUs).toBe(7000 * S);
    expect(segs.filter((s) => s.last)).toHaveLength(1);
  });
});

describe("shouldSegment", () => {
  const enc = { videoAction: "encode" as const, mediaClass: "video" as const };
  const long = { durationSecs: RESUMABLE_AUTO_MIN_SECS + 1 };
  const short = { durationSecs: 600 };

  it("auto: on for long video, off for short", () => {
    expect(shouldSegment(enc, long, null)).toBe(true);
    expect(shouldSegment(enc, short, undefined)).toBe(false);
  });
  it("explicit flags win for video", () => {
    expect(shouldSegment(enc, short, true)).toBe(true);
    expect(shouldSegment(enc, long, false)).toBe(false);
  });
  it("never for audio, copy plans or unknown duration", () => {
    expect(shouldSegment({ ...enc, mediaClass: "audio" }, long, true)).toBe(false);
    expect(shouldSegment(enc, { ...long, mediaClass: "audio" }, true)).toBe(false);
    expect(shouldSegment({ ...enc, videoAction: "copy" }, long, true)).toBe(false);
    expect(shouldSegment(enc, { durationSecs: 0 }, true)).toBe(false);
  });
});

const plan = {
  sourceFile: "/m/Movie.mkv",
  outputFile: "/m/Prestron-Encoded/Movie.mkv",
  partFile: "/m/Prestron-Encoded/Movie.mkv.part",
  estimatedOutputDir: "/m/Prestron-Encoded",
  videoAction: "encode",
  profile: {
    name: "movie",
    codec: "libx265",
    crf: 20,
    preset: "slow",
    pixFmt: "yuv420p10le",
    x265Params: "hdr10=1:repeat-headers=1",
  },
  extraVideoArgs: ["-color_primaries", "bt2020"],
  fpsModeFlag: "-fps_mode",
  fpsModeValue: "passthrough",
  brandingEnabled: true,
  brandingSkipTags: ["comment"],
  subtitleActions: [
    { sourceIndex: 3, codec: "mov_text", action: "convert", outputCodec: "srt" },
    { sourceIndex: 4, codec: "hdmv_pgs_subtitle", action: "drop" },
    { sourceIndex: 5, codec: "ass", action: "copy" },
  ],
  copyVideoStreams: [{ index: 6, attachedPic: true }],
  reasons: [],
  warnings: [],
} as unknown as EncodePlan;

describe("segmentFingerprint", () => {
  const src = { sizeBytes: 10, mtimeMs: 1000 };
  it("is stable and changes with settings or source identity", () => {
    const a = segmentFingerprint(plan, src, 300);
    expect(segmentFingerprint(plan, src, 300)).toBe(a);
    expect(segmentFingerprint(plan, { ...src, sizeBytes: 11 }, 300)).not.toBe(a);
    expect(segmentFingerprint(plan, src, 200)).not.toBe(a);
    const crf = { ...plan, profile: { ...plan.profile, crf: 21 } };
    expect(segmentFingerprint(crf, src, 300)).not.toBe(a);
  });
});

describe("segment paths", () => {
  it("lives under Prestron-Encoded/.prestron-segments/<job>", () => {
    expect(segmentDirFor("/m/Prestron-Encoded", "abc-1")).toBe(
      "/m/Prestron-Encoded/.prestron-segments/abc-1",
    );
    expect(segmentFileName(7)).toBe("seg-0007.mkv");
    expect(isSegmentDir("/m/Prestron-Encoded/.prestron-segments/abc-1", "abc-1")).toBe(true);
    expect(isSegmentDir("/m/Prestron-Encoded/.prestron-segments/abc-1", "other")).toBe(false);
    expect(isSegmentDir("/m/Prestron-Encoded", undefined)).toBe(false);
    expect(isSegmentDir("/m/.prestron-segments/../x")).toBe(false);
  });
});

describe("buildSegmentArgs", () => {
  it("segment 0: no -ss, -t to the first boundary, video only", () => {
    const args = buildSegmentArgs(plan, { idx: 0, startUs: 0, endUs: 300 * S, last: false }, "/o");
    expect(args).not.toContain("-ss");
    expect(args.slice(args.indexOf("-t"), args.indexOf("-t") + 2)).toEqual(["-t", "300.000000"]);
    expect(args).toEqual(expect.arrayContaining(["-an", "-sn", "-dn", "-map", "0:V:0"]));
    expect(args.slice(args.indexOf("-x265-params"), args.indexOf("-x265-params") + 2)).toEqual([
      "-x265-params",
      "hdr10=1:repeat-headers=1",
    ]);
    expect(args).toContain("bt2020");
    expect(args.at(-1)).toBe("/o");
    expect(args.indexOf("-ss")).toBe(-1);
  });

  it("middle segment seeks on input; last segment has no -t", () => {
    const mid = buildSegmentArgs(
      plan,
      { idx: 2, startUs: 600_000_011, endUs: 900 * S, last: false },
      "/o",
    );
    expect(mid.indexOf("-ss")).toBeLessThan(mid.indexOf("-i"));
    expect(mid[mid.indexOf("-ss") + 1]).toBe("600.000011");
    expect(mid[mid.indexOf("-t") + 1]).toBe("299.999989");
    const last = buildSegmentArgs(
      plan,
      { idx: 3, startUs: 900 * S, endUs: 1000 * S, last: true },
      "/o",
    );
    expect(last).not.toContain("-t");
  });
});

describe("buildConcatList", () => {
  it("writes relative names and exact durations; segment 0 minus its start offset", () => {
    const list = buildConcatList(
      [
        { startUs: 0, endUs: 300 * S, last: false, fileName: "seg-0000.mkv" },
        { startUs: 300 * S, endUs: 600 * S, last: false, fileName: "seg-0001.mkv" },
        { startUs: 600 * S, endUs: 700 * S, last: true, fileName: "seg-0002.mkv" },
      ],
      208_000,
    );
    expect(list).toBe(
      [
        "ffconcat version 1.0",
        "file 'seg-0000.mkv'",
        "duration 299.792000",
        "file 'seg-0001.mkv'",
        "duration 300.000000",
        "file 'seg-0002.mkv'",
        "",
      ].join("\n"),
    );
  });

  it("rejects unsafe file names", () => {
    expect(() =>
      buildConcatList([{ startUs: 0, endUs: 1, last: true, fileName: "a'b.mkv" }], 0),
    ).toThrow(/Unsafe/);
  });
});

describe("buildMuxArgs", () => {
  it("maps video from the concat input and everything else once from the source", () => {
    const args = buildMuxArgs(plan, "/m/Prestron-Encoded/.prestron-segments/j/list.ffconcat", 0);
    const joined = args.join(" ");
    expect(args).not.toContain("-itsoffset");
    expect(joined).toContain("-f concat -i /m/Prestron-Encoded/.prestron-segments/j/list.ffconcat");
    expect(joined).toContain("-protocol_whitelist file -i /m/Movie.mkv");
    expect(joined).toContain(
      "-map 0:v:0 -map 1:6 -map 1:a? -map 1:3 -map 1:5 -map 1:t? -map_chapters 1 -map_metadata 1",
    );
    expect(args).not.toContain("1:4");
    expect(joined).toContain("-c:a copy -c:s:0 srt -c:s:1 copy -c:t copy -c:v:0 copy");
    expect(joined).toContain("-c:v:1 copy -disposition:v:1 attached_pic");
    expect(joined).toContain("-metadata encoding_tool=");
    expect(joined).not.toContain("-metadata comment=");
    expect(args.slice(-3)).toEqual(["-f", "matroska", "/m/Prestron-Encoded/Movie.mkv.part"]);
  });

  it("uses -itsoffset for a non-zero first video timestamp and the kind's audio recipe", () => {
    const withAudio = {
      ...plan,
      audio: { codec: "libopus", outputCodec: "opus", bitrateKbps: 128 },
      subtitleActions: undefined,
    } as unknown as EncodePlan;
    const args = buildMuxArgs(withAudio, "/l", 208_000);
    expect(args.slice(args.indexOf("-itsoffset"), args.indexOf("-itsoffset") + 2)).toEqual([
      "-itsoffset",
      "0.208000",
    ]);
    expect(args.indexOf("-itsoffset")).toBeLessThan(args.indexOf("concat"));
    expect(args.join(" ")).toContain("-c:a libopus -vbr on -b:a 128k");
    expect(args.join(" ")).toContain("-map 1:s? ");
  });
});

describe("segment 0 origin", () => {
  it("firstFrameFromProbe: smallest pts relative to the container start, discards ignored", () => {
    const json = {
      streams: [{ time_base: "1/90000" }],
      format: { start_time: "1.543444" },
      packets: [
        { pts: 141_000, flags: "K__" }, // 1.566667 s
        { pts: 148_500, flags: "___" },
        { pts: 133_500, flags: "__D" }, // discarded leading frame
        { pts: 144_750, flags: "___" },
      ],
    };
    expect(firstFrameFromProbe(json)).toBe(1_566_666 - 1_543_444);
    // Matroska with AAC priming: container starts 23 ms before the video.
    expect(
      firstFrameFromProbe({
        streams: [{ time_base: "1/1000" }],
        format: { start_time: "-0.023000" },
        packets: [{ pts: 0, flags: "K__" }],
      }),
    ).toBe(23_000);
    // Negative pts floor (never later than the frame); result clamps at 0.
    expect(
      firstFrameFromProbe({
        streams: [{ time_base: "1/3" }],
        format: { start_time: "-1.000000" },
        packets: [{ pts: -1 }],
      }),
    ).toBe(666_666);
    expect(firstFrameFromProbe({ streams: [{ time_base: "1/1000" }], packets: [] })).toBeNull();
    expect(firstFrameFromProbe({ packets: [{ pts: 1 }] })).toBeNull();
    expect(firstFrameFromProbe(null)).toBeNull();
  });

  it("framecrcFirstPtsUs reads the first frame in the stream time base", () => {
    const out = [
      "#software: Lavf62.3.100",
      "#tb 0: 1/12",
      "#media_type 0: video",
      "#dimensions 0: 160x90",
      "0,          6,          6,        1,    21600, 0x2e3db9e6",
    ].join("\n");
    expect(framecrcFirstPtsUs(out)).toBe(500_000);
    expect(
      framecrcFirstPtsUs("#tb 0: 1/1000\n0,          0,          0,        1,    1, 0x0\n"),
    ).toBe(0);
    expect(framecrcFirstPtsUs("#tb 0: 1/12\n")).toBeNull();
    expect(framecrcFirstPtsUs("0, 1, 1, 1, 1, 0x0")).toBeNull();
    expect(framecrcFirstPtsUs("")).toBeNull();
  });

  it("seg0DurationUs measures the cut from where the first frame lands", () => {
    // Video 23 ms after the container start, rounded to 0 on the output: cut at 3.000 - 1 ms.
    expect(seg0DurationUs(3_023_000, 23_000, 0)).toBe(2_999_000);
    // Video delayed 0.5 s and placed at 0.5 s: same as the container-relative boundary.
    expect(seg0DurationUs(3_500_000, 500_000, 500_000)).toBe(3_499_000);
    // Video at 0.3 s rounded up to 1/12 grid (0.333 s).
    expect(seg0DurationUs(3_300_000, 300_000, 333_333)).toBe(3_332_333);
    expect(seg0DurationUs(10, 10, 0)).toBe(1);
  });

  it("buildSegmentArgs uses an explicit -t length when given", () => {
    const args = buildSegmentArgs(
      plan,
      { idx: 0, startUs: 0, endUs: 3_023_000, last: false },
      "/o",
      2_999_000,
    );
    expect(args[args.indexOf("-t") + 1]).toBe("2.999000");
    expect(args).not.toContain("-ss");
  });

  it("muxAudioMapArgs maps all source audio from input 1", () => {
    expect(muxAudioMapArgs(plan)).toEqual(["-map", "1:a?"]);
  });
});
