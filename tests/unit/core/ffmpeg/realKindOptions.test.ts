/**
 * Real ffmpeg: music tags survive FLAC -> Opus/AAC/MP3/FLAC into artist/album folders,
 * Ogg sources keep their (stream-level) tags, and video kind options (audio order,
 * default track, subtitle languages, 8-bit) produce the expected streams.
 * Skipped when ffmpeg or the needed encoders are missing.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execa } from "execa";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ffmpegUsable } from "../../../helpers/ffmpegAvailable.js";
import { buildArgs } from "../../../../src/core/ffmpeg/argBuilder.js";
import { runEncode } from "../../../../src/core/ffmpeg/runner.js";
import { prepareOutput } from "../../../../src/core/ffmpeg/prepareOutput.js";
import { buildPlan } from "../../../../src/core/policy/planBuilder.js";
import { probeFile } from "../../../../src/core/probe/index.js";
import { verifyOutput, buildVerifyOptions } from "../../../../src/core/verify/index.js";
import { AUDIO_RECIPES, MUSIC_FOLDER_TEMPLATE } from "../../../../src/core/media/presets.js";
import {
  detectCapabilities,
  type FfmpegCapabilities,
  type ProcessRunner,
} from "../../../../src/core/ffmpeg/capabilities.js";

const runner: ProcessRunner = {
  async run(binary, args, options) {
    const r = await execa(binary, args, {
      reject: false,
      ...(options?.timeoutMs ? { timeout: options.timeoutMs } : {}),
    });
    return { stdout: r.stdout, stderr: r.stderr, exitCode: r.exitCode ?? 1 };
  },
};
// Placeholder until beforeAll detects the real binary: hard-coded 7.0 caps emit
// `-fps_mode`, which ffmpeg 4.4 (Ubuntu 22.04) rejects.
let caps: FfmpegCapabilities = {
  version: { major: 7, minor: 0, patch: 0, raw: "7.0" },
  hasLibx265: true,
  fpsModeFlag: "-fps_mode",
  fpsModeValue: "passthrough",
};
const cls = { kind: "unknown" as const, confidence: 0, reasons: [] };

const TAGS: Record<string, string> = {
  title: "First Song",
  artist: "Some Band",
  album_artist: "Some Band",
  album: "Greatest Hits",
  track: "3/12",
  disc: "1/2",
  date: "2001",
  genre: "Rock",
};

let dir = "";
let flacSrc = "";
let encoders = "";
let available = false;

function lower(tags: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(tags).map(([k, v]) => [k.toLowerCase(), v]));
}

beforeAll(async () => {
  available = ffmpegUsable({ encoders: ["flac"] });
  if (!available) return;
  caps = await detectCapabilities(runner, "ffmpeg");
  encoders = (await execa("ffmpeg", ["-hide_banner", "-encoders"])).stdout;
  dir = await mkdtemp(join(tmpdir(), "prestron-kindopt-real-"));
  const cover = join(dir, "cover.jpg");
  await execa("ffmpeg", [
    ...["-v", "error", "-y", "-f", "lavfi", "-i", "color=red:s=64x64"],
    ...["-frames:v", "1", cover],
  ]);
  flacSrc = join(dir, "01.flac");
  await execa("ffmpeg", [
    ...["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=2"],
    ...["-i", cover, "-map", "0:a", "-map", "1:v", "-c:a", "flac", "-c:v", "mjpeg"],
    ...["-disposition:v", "attached_pic"],
    ...Object.entries(TAGS).flatMap(([k, v]) => ["-metadata", `${k}=${v}`]),
    flacSrc,
  ]);
});

afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

const cases = [
  { name: "opus", recipe: AUDIO_RECIPES.opus, encoder: "libopus", ext: "opus" },
  { name: "aac", recipe: AUDIO_RECIPES.aac, encoder: "aac", ext: "m4a" },
  { name: "mp3", recipe: AUDIO_RECIPES.mp3, encoder: "libmp3lame", ext: "mp3" },
  { name: "flac", recipe: AUDIO_RECIPES.flac, encoder: "flac", ext: "flac" },
] as const;

describe("real ffmpeg: music tags and folder templates", () => {
  for (const c of cases) {
    it(`flac -> ${c.name} keeps artist/album/album_artist/track/disc/date/genre`, async (ctx) => {
      if (!available || !encoders.includes(c.encoder)) return ctx.skip();
      const info = await probeFile(flacSrc, runner);
      const plan = buildPlan(info, cls, caps, {
        kind: "music",
        audioOverride: c.recipe,
        namingTemplate: MUSIC_FOLDER_TEMPLATE,
      });
      expect(plan.outputFile).toBe(
        join(dir, "Prestron-Encoded", "Some Band", "Greatest Hits", `03 - First Song.${c.ext}`),
      );
      await prepareOutput(plan); // creates the nested album folder
      const res = await runEncode(buildArgs(plan, caps), { sourceDurationSecs: info.durationSecs });
      expect(res.error ?? "").toBe("");
      expect(res.ok).toBe(true);

      const out = await probeFile(plan.partFile, runner);
      const tags = lower(out.tags);
      expect(tags["title"]).toBe("First Song");
      expect(tags["artist"]).toBe("Some Band");
      expect(tags["album_artist"]).toBe("Some Band");
      expect(tags["album"]).toBe("Greatest Hits");
      expect(tags["track"]?.split("/")[0]).toBe("3");
      expect(tags["disc"]?.split("/")[0]).toBe("1");
      expect(tags["date"]).toBe("2001");
      expect(tags["genre"]).toBe("Rock");
      const v = await verifyOutput(plan.partFile, runner, buildVerifyOptions(info, plan));
      expect(v).toMatchObject({ ok: true });
    }, 60_000);
  }

  it("an Ogg/Opus source (tags on the stream) keeps its tags when re-encoded to MP3", async (ctx) => {
    if (!available || !encoders.includes("libopus") || !encoders.includes("libmp3lame")) {
      return ctx.skip();
    }
    const opusSrc = join(dir, "ogg-src.opus");
    await execa("ffmpeg", [
      ...["-v", "error", "-y", "-i", flacSrc, "-map", "0:a", "-c:a", "libopus"],
      ...["-map_metadata", "0", opusSrc],
    ]);
    const info = await probeFile(opusSrc, runner);
    expect(info.tagsOnAudioStream).toBe(true);
    const plan = buildPlan(info, cls, caps, { kind: "music", audioOverride: AUDIO_RECIPES.mp3 });
    await prepareOutput(plan);
    const res = await runEncode(buildArgs(plan, caps), { sourceDurationSecs: info.durationSecs });
    expect(res.ok).toBe(true);
    const out = await probeFile(plan.partFile, runner);
    expect(lower(out.tags)).toMatchObject({
      title: "First Song",
      artist: "Some Band",
      album: "Greatest Hits",
      genre: "Rock",
    });
  }, 60_000);
});

describe("real ffmpeg: video kind options", () => {
  it("jpn audio first + default, English-only subtitles, 8-bit", async (ctx) => {
    if (!available || !ffmpegUsable({ encoders: ["libx265", "mpeg4", "aac"] })) return ctx.skip();
    const eng = join(dir, "eng.srt");
    const fre = join(dir, "fre.srt");
    await writeFile(eng, "1\n00:00:00,000 --> 00:00:01,000\nHello\n");
    await writeFile(fre, "1\n00:00:00,000 --> 00:00:01,000\nBonjour\n");
    const src = join(dir, "Show - 01.mkv");
    await execa("ffmpeg", [
      ...["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=size=64x64:rate=10:duration=1"],
      ...["-f", "lavfi", "-i", "sine=frequency=440:duration=1"],
      ...["-f", "lavfi", "-i", "sine=frequency=880:duration=1"],
      ...["-i", eng, "-i", fre],
      ...["-map", "0:v", "-map", "1:a", "-map", "2:a", "-map", "3:s", "-map", "4:s"],
      ...["-c:v", "mpeg4", "-c:a", "aac", "-c:s", "srt"],
      ...["-metadata:s:a:0", "language=eng", "-metadata:s:a:1", "language=jpn"],
      ...["-metadata:s:s:0", "language=eng", "-metadata:s:s:1", "language=fre"],
      ...["-disposition:a:0", "default", "-disposition:a:1", "0"],
      src,
    ]);
    const info = await probeFile(src, runner);
    expect(info.audio.map((a) => a.language)).toEqual(["eng", "jpn"]);

    const plan = buildPlan(info, cls, caps, {
      kind: "anime",
      crfOverride: 35,
      presetOverride: "ultrafast",
      audioLanguageOrder: ["jpn"],
      subtitleLanguages: ["eng"],
      tenBit: false,
    });
    await prepareOutput(plan);
    const res = await runEncode(buildArgs(plan, caps), { sourceDurationSecs: info.durationSecs });
    expect(res.error ?? "").toBe("");
    expect(res.ok).toBe(true);

    const out = await probeFile(plan.partFile, runner);
    expect(out.audio.map((a) => a.language)).toEqual(["jpn", "eng"]);
    expect(out.audio.map((a) => a.isDefault)).toEqual([true, false]);
    expect(out.subtitles.map((s) => s.language)).toEqual(["eng"]);
    expect(out.video.codec).toBe("hevc");
    expect(out.video.pixFmt).toBe("yuv420p");
    const v = await verifyOutput(plan.partFile, runner, buildVerifyOptions(info, plan));
    expect(v).toMatchObject({ ok: true });
  }, 120_000);
});
