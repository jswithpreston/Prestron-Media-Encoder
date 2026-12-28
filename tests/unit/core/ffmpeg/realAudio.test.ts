/**
 * Real ffmpeg audio round trips (skipped when ffmpeg lacks the encoder).
 * Exercises probe -> plan -> args -> encode -> verify for each audio recipe.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execa } from "execa";
import { ffmpegUsable } from "../../../helpers/ffmpegAvailable.js";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildArgs } from "../../../../src/core/ffmpeg/argBuilder.js";
import { runEncode } from "../../../../src/core/ffmpeg/runner.js";
import { prepareOutput } from "../../../../src/core/ffmpeg/prepareOutput.js";
import { buildPlan } from "../../../../src/core/policy/planBuilder.js";
import { probeFile } from "../../../../src/core/probe/index.js";
import { verifyOutput, buildVerifyOptions } from "../../../../src/core/verify/index.js";
import { AUDIO_RECIPES } from "../../../../src/core/media/presets.js";
import type {
  FfmpegCapabilities,
  ProcessRunner,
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
const caps: FfmpegCapabilities = {
  version: { major: 7, minor: 0, patch: 0, raw: "7.0" },
  hasLibx265: false,
  fpsModeFlag: "-fps_mode",
  fpsModeValue: "passthrough",
};

let dir = "";
let src = "";
let encoders = "";
let available = false;

beforeAll(async () => {
  available = ffmpegUsable({ encoders: ["flac"] });
  if (available) encoders = (await execa("ffmpeg", ["-hide_banner", "-encoders"])).stdout;
  if (!available) return;
  dir = await mkdtemp(join(tmpdir(), "prestron-audio-real-"));
  const cover = join(dir, "cover.jpg");
  await execa("ffmpeg", [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "color=red:s=64x64",
    "-frames:v",
    "1",
    cover,
  ]);
  src = join(dir, "01 Song.flac");
  await execa("ffmpeg", [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:duration=3",
    "-i",
    cover,
    "-map",
    "0:a",
    "-map",
    "1:v",
    "-c:a",
    "flac",
    "-c:v",
    "mjpeg",
    "-disposition:v",
    "attached_pic",
    "-metadata",
    "title=Song",
    "-metadata",
    "artist=Band",
    src,
  ]);
});

afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

const cases = [
  { name: "opus", recipe: AUDIO_RECIPES.opus, encoder: "libopus", ext: "opus", cover: false },
  { name: "flac", recipe: AUDIO_RECIPES.flac, encoder: "flac", ext: "flac", cover: true },
  { name: "aac", recipe: AUDIO_RECIPES.aac, encoder: "aac", ext: "m4a", cover: true },
  { name: "mp3", recipe: AUDIO_RECIPES.mp3, encoder: "libmp3lame", ext: "mp3", cover: true },
] as const;

describe("real ffmpeg: audio-only encodes", () => {
  for (const c of cases) {
    it(`flac -> ${c.name}: probe, encode, verify${c.cover ? " (cover kept)" : ""}`, async (ctx) => {
      if (!available || !encoders.includes(c.encoder)) return ctx.skip();
      const info = await probeFile(src, runner);
      expect(info.mediaClass).toBe("audio");
      expect(info.coverArt).toHaveLength(1);
      expect(info.tags["TITLE"] ?? info.tags["title"]).toBe("Song");

      const plan = buildPlan(info, { kind: "unknown", confidence: 0, reasons: [] }, caps, {
        kind: "music",
        audioOverride: c.recipe,
      });
      expect(plan.outputFile.endsWith(`Band - Song.${c.ext}`)).toBe(true);
      await prepareOutput(plan);
      const res = await runEncode(buildArgs(plan, caps), { sourceDurationSecs: info.durationSecs });
      expect(res.error ?? "").toBe("");
      expect(res.ok).toBe(true);

      const out = await probeFile(plan.partFile, runner);
      expect(out.mediaClass).toBe("audio");
      expect(out.audio[0]?.codec).toBe(plan.audio?.outputCodec);
      expect((out.coverArt ?? []).length > 0).toBe(c.cover);

      const v = await verifyOutput(plan.partFile, runner, buildVerifyOptions(info, plan));
      expect(v).toMatchObject({ ok: true });
    }, 60_000);
  }
});
