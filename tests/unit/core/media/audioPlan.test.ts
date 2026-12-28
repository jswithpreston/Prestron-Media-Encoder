import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtemp, writeFile, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildPlan } from "../../../../src/core/policy/planBuilder.js";
import { buildArgs } from "../../../../src/core/ffmpeg/argBuilder.js";
import { buildOutputName } from "../../../../src/core/naming/index.js";
import { probeFile, isAudioOnly, type MediaInfo } from "../../../../src/core/probe/index.js";
import { verifyOutput, buildVerifyOptions } from "../../../../src/core/verify/index.js";
import { scanDirectory } from "../../../../src/core/scanner/index.js";
import { recommend } from "../../../../src/core/recommendation/index.js";
import { estimateSize } from "../../../../src/core/estimation/index.js";
import { MEDIA_KINDS } from "../../../../src/core/media/kind.js";
import { AUDIO_RECIPES } from "../../../../src/core/media/presets.js";
import type {
  FfmpegCapabilities,
  ProcessRunner,
} from "../../../../src/core/ffmpeg/capabilities.js";

const caps: FfmpegCapabilities = {
  version: { major: 7, minor: 0, patch: 0, raw: "7.0" },
  hasLibx265: true,
  fpsModeFlag: "-fps_mode",
  fpsModeValue: "passthrough",
};
const cls = { kind: "unknown" as const, confidence: 0.1, reasons: [] };

function videoInfo(over: Partial<MediaInfo> = {}): MediaInfo {
  return {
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
    ...over,
  };
}

function audioInfo(over: Partial<MediaInfo> = {}): MediaInfo {
  return {
    ...videoInfo(),
    path: "/music/Band/01 Song.flac",
    container: "flac",
    durationSecs: 200,
    sizeBytes: 30_000_000,
    mediaClass: "audio",
    video: { ...videoInfo().video, codec: "none", width: 0, height: 0 },
    audio: [{ index: 0, codec: "flac", channels: 2, isDefault: true, isForced: false }],
    tags: { TITLE: "Song", ARTIST: "Band", ALBUM: "LP", track: "3/10" },
    coverArt: [{ index: 1, codec: "mjpeg", attachedPic: true }],
    ...over,
  };
}

describe("argBuilder per kind", () => {
  it("anime: x265 slower crf 20, 10-bit, copies audio/subs", () => {
    const p = buildPlan(videoInfo(), cls, caps, { kind: "anime" });
    const a = buildArgs(p, caps);
    expect(p.kind).toBe("anime");
    expect(a).toContain("libx265");
    expect(a[a.indexOf("-crf") + 1]).toBe("20");
    expect(a[a.indexOf("-preset") + 1]).toBe("slower");
    expect(a[a.indexOf("-pix_fmt") + 1]).toBe("yuv420p10le");
    expect(a[a.indexOf("-x265-params") + 1]).toContain("psy-rd=1.0");
    expect(a[a.indexOf("-c:a") + 1]).toBe("copy");
    expect(a).toContain("-c:t");
  });

  it("series: crf 22 medium", () => {
    const a = buildArgs(buildPlan(videoInfo(), cls, caps, { kind: "series" }), caps);
    expect(a[a.indexOf("-crf") + 1]).toBe("22");
    expect(a[a.indexOf("-preset") + 1]).toBe("medium");
  });

  it("movie: crf 20 slow, aq-mode=3", () => {
    const a = buildArgs(buildPlan(videoInfo(), cls, caps, { kind: "movie" }), caps);
    expect(a[a.indexOf("-crf") + 1]).toBe("20");
    expect(a[a.indexOf("-preset") + 1]).toBe("slow");
    expect(a[a.indexOf("-x265-params") + 1]).toContain("aq-mode=3");
  });

  it("movie: HDR10 metadata still re-injected", () => {
    const info = videoInfo();
    info.video = {
      ...info.video,
      isHdr: true,
      colorTransfer: "smpte2084",
      masteringDisplay: "G(1,2)B(3,4)R(5,6)WP(7,8)L(1000,1)",
      maxCll: "1000,400",
    };
    const a = buildArgs(buildPlan(info, cls, caps, { kind: "movie" }), caps);
    expect(a[a.indexOf("-x265-params") + 1]).toContain("hdr10=1");
  });

  it("musicVideo: crf 20, audio copied by default, aac on request", () => {
    const p = buildPlan(videoInfo({ path: "/v/Band - Song.mp4" }), cls, caps, {
      kind: "musicVideo",
    });
    const a = buildArgs(p, caps);
    expect(a[a.indexOf("-crf") + 1]).toBe("20");
    expect(a[a.indexOf("-c:a") + 1]).toBe("copy");
    expect(p.audio).toBeUndefined();

    const p2 = buildPlan(videoInfo(), cls, caps, {
      kind: "musicVideo",
      audioOverride: AUDIO_RECIPES.aac,
    });
    const a2 = buildArgs(p2, caps);
    expect(a2[a2.indexOf("-c:a") + 1]).toBe("aac");
    expect(a2[a2.indexOf("-b:a") + 1]).toBe("256k");
    expect(buildVerifyOptions(videoInfo(), p2).audioTranscoded).toBe(true);
  });

  it("explicit crf/preset overrides beat the kind", () => {
    const p = buildPlan(videoInfo(), cls, caps, {
      kind: "anime",
      crfOverride: 17,
      presetOverride: "veryslow",
    });
    expect(p.profile.crf).toBe(17);
    expect(p.profile.preset).toBe("veryslow");
  });

  it("music: libopus, -vn without cover, .opus, matroska not used", () => {
    const p = buildPlan(audioInfo(), cls, caps, { kind: "music" });
    const a = buildArgs(p, caps);
    expect(p.mediaClass).toBe("audio");
    expect(p.videoAction).toBe("none");
    expect(p.outputFile.endsWith("Band - Song.opus")).toBe(true);
    expect(a).toContain("-vn");
    expect(a).not.toContain("matroska");
    expect(a[a.indexOf("-c:a") + 1]).toBe("libopus");
    expect(a[a.indexOf("-b:a") + 1]).toBe("160k");
    expect(a[a.indexOf("-f") + 1]).toBe("opus");
    expect(a[a.length - 1]).toBe(p.partFile);
    expect(p.warnings.some((w) => /cover/i.test(w))).toBe(true);
    const maps = a.flatMap((x, i) => (x === "-map" ? [a[i + 1]] : []));
    expect(maps).toEqual(["0:a:0"]);
    expect(a).toContain("-map_metadata");
  });
});

describe("audio plans", () => {
  it("flac keeps cover as attached_pic and writes .flac", () => {
    const p = buildPlan(
      audioInfo({
        audio: [{ index: 0, codec: "wav", channels: 2, isDefault: true, isForced: false }],
      }),
      cls,
      caps,
      {
        kind: "music",
        audioOverride: AUDIO_RECIPES.flac,
      },
    );
    const a = buildArgs(p, caps);
    expect(p.outputFile.endsWith(".flac")).toBe(true);
    expect(a).toContain("-disposition:v:0");
    expect(a).not.toContain("-vn");
    expect(a[a.indexOf("-f") + 1]).toBe("flac");
    expect(a).not.toContain("-b:a");
    const maps = a.flatMap((x, i) => (x === "-map" ? [a[i + 1]] : []));
    expect(maps).toEqual(["0:a:0", "0:1"]);
  });

  it("aac -> .m4a with ipod muxer; mp3 -> .mp3", () => {
    const m4a = buildPlan(audioInfo(), cls, caps, {
      kind: "music",
      audioOverride: AUDIO_RECIPES.aac,
    });
    expect(m4a.outputFile.endsWith(".m4a")).toBe(true);
    expect(buildArgs(m4a, caps)).toContain("ipod");
    const mp3 = buildPlan(audioInfo(), cls, caps, {
      kind: "music",
      audioOverride: AUDIO_RECIPES.mp3,
    });
    expect(mp3.outputFile.endsWith(".mp3")).toBe(true);
    expect(mp3.audio?.outputCodec).toBe("mp3");
  });

  it("audio-only source plans as audio even without a kind; coverArt drop works", () => {
    const p = buildPlan(audioInfo(), cls, caps, {
      audioOverride: AUDIO_RECIPES.flac,
      coverArt: "drop",
    });
    expect(p.mediaClass).toBe("audio");
    expect(buildArgs(p, caps)).toContain("-vn");
  });

  it("warns when flac is chosen for lossy source and lossy->same codec", () => {
    const lossy = audioInfo({
      audio: [{ index: 0, codec: "mp3", channels: 2, isDefault: true, isForced: false }],
    });
    const p = buildPlan(lossy, cls, caps, { audioOverride: AUDIO_RECIPES.flac });
    expect(p.warnings.some((w) => w.includes('lossy'))).toBe(true);
    const p2 = buildPlan(lossy, cls, caps, { audioOverride: AUDIO_RECIPES.mp3 });
    expect(p2.warnings.some((w) => w.includes('already mp3'))).toBe(true);
  });

  it("music kind on a video source extracts audio with a reason", () => {
    const p = buildPlan(videoInfo(), cls, caps, { kind: "music" });
    expect(p.mediaClass).toBe("audio");
    expect(p.reasons.some((r) => r.includes('extracting the audio'))).toBe(true);
    expect(buildArgs(p, caps)).toContain("-vn");
  });

  it("video kind on an audio-only source falls back to audio output", () => {
    const p = buildPlan(audioInfo(), cls, caps, { kind: "movie" });
    expect(p.mediaClass).toBe("audio");
    expect(p.warnings.some((w) => w.includes('no video'))).toBe(true);
  });

  it("every kind builds a plan whose args end with the part file", () => {
    for (const kind of MEDIA_KINDS) {
      const src = kind === "music" ? audioInfo() : videoInfo();
      const p = buildPlan(src, cls, caps, { kind });
      const a = buildArgs(p, caps);
      expect(a[a.length - 1]).toBe(p.partFile);
      expect(p.kind).toBe(kind);
    }
  });

  it("video plans without a kind are unchanged (no kind/audio/mediaClass)", () => {
    const p = buildPlan(videoInfo(), cls, caps);
    expect(p.kind).toBeUndefined();
    expect(p.audio).toBeUndefined();
    expect(p.mediaClass).toBeUndefined();
    expect(p.outputFile.endsWith(".mkv")).toBe(true);
  });

  it("recommend and estimate handle audio", () => {
    const rec = recommend(audioInfo());
    expect(rec.action).toBe("encode");
    const est = estimateSize(audioInfo(), rec);
    expect(est.likelyBytes).toBeLessThan(30_000_000);
    const lossy = recommend(
      audioInfo({
        audio: [{ index: 0, codec: "mp3", channels: 2, isDefault: true, isForced: false }],
      }),
    );
    expect(lossy.action).toBe("skip");
  });
});

describe("naming for audio", () => {
  it("artist - title with tag fallback to file stem and custom ext", () => {
    expect(buildOutputName({ mediaInfo: audioInfo(), ext: "opus" })).toBe("Band - Song.opus");
    expect(
      buildOutputName({
        mediaInfo: audioInfo({ tags: {} }),
        ext: "flac",
      }),
    ).toBe("01 Song.flac");
    expect(
      buildOutputName({
        mediaInfo: audioInfo(),
        ext: "m4a",
        template: "{track:02} - {title}.{ext}",
      }),
    ).toBe("03 - Song.m4a");
  });

  it("default video name is still .mkv", () => {
    expect(buildOutputName({ mediaInfo: videoInfo() })).toMatch(/\.mkv$/);
  });
});

describe("probe audio-only", () => {
  const json = JSON.stringify({
    streams: [
      { index: 0, codec_type: "audio", codec_name: "flac", channels: 2, sample_rate: "44100" },
      {
        index: 1,
        codec_type: "video",
        codec_name: "mjpeg",
        width: 500,
        height: 500,
        disposition: { attached_pic: 1 },
      },
    ],
    chapters: [],
    format: {
      format_name: "flac",
      duration: "200.0",
      size: "30000000",
      bit_rate: "1000000",
      tags: { TITLE: "Song" },
    },
  });
  const runner: ProcessRunner = {
    run: () => Promise.resolve({ stdout: json, stderr: "", exitCode: 0 }),
  };

  it("returns audio MediaInfo with cover art and placeholder video", async () => {
    const info = await probeFile("/m/a.flac", runner);
    expect(isAudioOnly(info)).toBe(true);
    expect(info.video.codec).toBe("none");
    expect(info.audio[0]?.codec).toBe("flac");
    expect(info.coverArt).toHaveLength(1);
    expect(info.tags["TITLE"]).toBe("Song");
    expect(info.nonVideoSizeBytes).toBe(info.sizeBytes);
  });

  it("still throws without audio or video", async () => {
    const empty: ProcessRunner = {
      run: () =>
        Promise.resolve({
          stdout: JSON.stringify({ streams: [{ index: 0, codec_type: "data" }], format: {} }),
          stderr: "",
          exitCode: 0,
        }),
    };
    await expect(probeFile("/m/x.bin", empty)).rejects.toThrow(/no video stream/);
  });
});

describe("scanner audio + verify audio", () => {
  let dir = "";
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "prestron-audio-"));
    await mkdir(join(dir, "Album"));
    for (const n of [
      "Album/01.flac",
      "Album/02.mp3",
      "Album/03.opus",
      "Album/x.m4a",
      "ep.S01E01.mkv",
      "n.txt",
    ]) {
      await writeFile(join(dir, n), "x");
    }
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("default scan stays video-only", async () => {
    const r = await scanDirectory(dir);
    expect(r.files.map((f) => f.path.split("/").pop())).toEqual(["ep.S01E01.mkv"]);
  });

  it("kind music scans audio files without episode parsing", async () => {
    const r = await scanDirectory(dir, { kind: "music" });
    expect(r.files.map((f) => f.path.split("/").pop())).toEqual([
      "01.flac",
      "02.mp3",
      "03.opus",
      "x.m4a",
    ]);
    expect(r.files.every((f) => f.episode === null && f.mediaClass === "audio")).toBe(true);
  });

  it("mediaClass all returns both", async () => {
    const r = await scanDirectory(dir, { mediaClass: "all" });
    expect(r.files).toHaveLength(5);
  });

  function probeRunner(streams: unknown[], duration = "200.0"): ProcessRunner {
    return {
      run(bin) {
        if (bin.includes("probe")) {
          return Promise.resolve({
            stdout: JSON.stringify({
              streams,
              chapters: [],
              format: { format_name: "ogg", duration, size: "1000", tags: { title: "S" } },
            }),
            stderr: "",
            exitCode: 0,
          });
        }
        return Promise.resolve({ stdout: "", stderr: "", exitCode: 0 });
      },
    };
  }
  const opts = () =>
    buildVerifyOptions(audioInfo(), buildPlan(audioInfo(), cls, caps, { kind: "music" }));

  it("buildVerifyOptions for audio plans", () => {
    const o = opts();
    expect(o.mediaClass).toBe("audio");
    expect(o.expectedAudioCodec).toBe("opus");
    expect(o.expectCoverArt).toBe(false); // opus drops the cover
  });

  it("verifies an audio-only output (no video checks)", async () => {
    const part = join(dir, "out.opus.part");
    await writeFile(part, "data");
    const r = await verifyOutput(
      part,
      probeRunner([{ index: 0, codec_type: "audio", codec_name: "opus" }]),
      opts(),
    );
    expect(r.ok).toBe(true);
  });

  it("fails on wrong codec, video present, missing cover, duration", async () => {
    const part = join(dir, "out2.opus.part");
    await writeFile(part, "data");
    const audio = { index: 0, codec_type: "audio", codec_name: "mp3" };
    expect((await verifyOutput(part, probeRunner([audio]), opts())).failedCheck).toBe(
      "audio-codec-mismatch",
    );
    const vid = { index: 1, codec_type: "video", codec_name: "h264", width: 2, height: 2 };
    const good = { index: 0, codec_type: "audio", codec_name: "opus" };
    expect((await verifyOutput(part, probeRunner([good, vid]), opts())).failedCheck).toBe(
      "unexpected-video-stream",
    );
    expect((await verifyOutput(part, probeRunner([good], "10"), opts())).failedCheck).toBe(
      "duration-mismatch",
    );
    const cov = { ...opts(), expectCoverArt: true };
    expect((await verifyOutput(part, probeRunner([good]), cov)).failedCheck).toBe(
      "cover-art-missing",
    );
  });
});
