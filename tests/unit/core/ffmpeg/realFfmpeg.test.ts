/**
 * Integration-ish tests against the real ffmpeg/ffprobe binaries (skipped when
 * they are not installed). libx265 is not required: the video is stream-copied,
 * which still exercises explicit mapping, subtitle conversion, cover-art
 * handling, -protocol_whitelist and verification end to end.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execa } from "execa";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildArgs } from "../../../../src/core/ffmpeg/argBuilder.js";
import { runEncode } from "../../../../src/core/ffmpeg/runner.js";
import { prepareOutput } from "../../../../src/core/ffmpeg/prepareOutput.js";
import { buildPlan } from "../../../../src/core/policy/planBuilder.js";
import { probeFile } from "../../../../src/core/probe/index.js";
import { verifyOutput } from "../../../../src/core/verify/index.js";
import type {
  FfmpegCapabilities,
  ProcessRunner,
} from "../../../../src/core/ffmpeg/capabilities.js";

const runner: ProcessRunner = {
  async run(binary, args, options) {
    const r = await execa(binary, args, {
      reject: false,
      ...(options?.timeoutMs ? { timeout: options.timeoutMs } : {}),
      ...(options?.signal ? { cancelSignal: options.signal } : {}),
    });
    return { stdout: r.stdout, stderr: r.stderr, exitCode: r.exitCode ?? 1 };
  },
};

async function haveFfmpeg(): Promise<boolean> {
  try {
    await execa("ffmpeg", ["-version"]);
    await execa("ffprobe", ["-version"]);
    return true;
  } catch {
    return false;
  }
}

const caps: FfmpegCapabilities = {
  version: { major: 7, minor: 0, patch: 0, raw: "7.0" },
  hasLibx265: true,
  fpsModeFlag: "-fps_mode",
  fpsModeValue: "passthrough",
};

let dir = "";
let available = false;
let src = "";

beforeAll(async () => {
  available = await haveFfmpeg();
  if (!available) return;
  dir = await mkdtemp(join(tmpdir(), "prestron-real-"));
  await writeFile(join(dir, "a.srt"), "1\n00:00:00,000 --> 00:00:01,000\nhi\n");
  await execa("ffmpeg", [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "testsrc=d=2:s=64x64:r=1",
    "-frames:v",
    "1",
    join(dir, "cover.jpg"),
  ]);
  src = join(dir, "Show.S01E01.mp4");
  await execa("ffmpeg", [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "testsrc=d=2:s=64x64:r=10",
    "-f",
    "lavfi",
    "-i",
    "sine=d=2",
    "-i",
    join(dir, "a.srt"),
    "-i",
    join(dir, "cover.jpg"),
    "-map",
    "0",
    "-map",
    "1",
    "-map",
    "2",
    "-map",
    "3",
    "-c:v:0",
    "mpeg4",
    "-c:v:1",
    "mjpeg",
    "-c:a",
    "aac",
    "-c:s",
    "mov_text",
    "-disposition:v:1",
    "attached_pic",
    "-metadata:s:a:0",
    "language=eng",
    src,
  ]);
});

afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe("real ffmpeg: cover art + mov_text source (CORE-H1/H2, SEC-L1)", () => {
  it("probes the real video stream, plans, encodes (copy), and verifies", async (ctx) => {
    if (!available) return ctx.skip();
    const info = await probeFile(src, runner);
    expect(info.video.codec).toBe("mpeg4");
    expect(info.coverArt).toHaveLength(1);
    expect(info.subtitles[0]?.codec).toBe("mov_text");

    const plan = buildPlan(info, { kind: "series", confidence: 0.9, reasons: [] }, caps);
    plan.videoAction = "copy"; // libx265 may be unavailable; mapping logic is what we test
    expect(plan.subtitleActions?.[0]?.action).toBe("convert");

    await prepareOutput(plan);
    const args = buildArgs(plan, caps);
    const res = await runEncode(args, { sourceDurationSecs: info.durationSecs });
    expect(res.error ?? "").toBe("");
    expect(res.ok).toBe(true);

    const out = await probeFile(plan.partFile, runner);
    expect(out.container).toContain("matroska");
    expect(out.subtitles[0]?.codec).toBe("subrip");
    expect(out.audio[0]?.language).toBe("eng");
    // Matroska stores the stream-copied cover as a second (1-frame) video track
    expect(out.attachmentCount).toBe(0);
    expect(out.video.codec).toBe("mpeg4");
    expect(out.extraVideoStreams).toHaveLength(1);

    const v = await verifyOutput(plan.partFile, runner, {
      sourceDurationSecs: info.durationSecs,
      sourceAudioCount: info.audio.length,
      sourceSubtitleCount: plan.expectedSubtitleCount ?? info.subtitles.length,
      sourceChapterCount: info.chapterCount,
      sourceIsHdr: false,
      sourceWidth: info.video.width,
      sourceHeight: info.video.height,
      sourceAttachmentCount: plan.expectedAttachmentCount,
      sourceAudio: info.audio.map((a) => ({ codec: a.codec, language: a.language })),
    });
    expect(v).toMatchObject({ ok: true });
  }, 60_000);

  it("a stale .part is removed by prepareOutput so -n does not fail", async (ctx) => {
    if (!available) return ctx.skip();
    const info = await probeFile(src, runner);
    const plan = buildPlan(info, { kind: "series", confidence: 0.9, reasons: [] }, caps);
    plan.videoAction = "copy";
    plan.partFile = join(dir, "stale.mkv.part");
    await writeFile(plan.partFile, "stale");
    const args = buildArgs(plan, caps);
    const failing = await runEncode(args);
    expect(failing.ok).toBe(false); // ffmpeg exits 0 with -n + existing file; runner must still fail
    expect(failing.error).toMatch(/already exists/i);
    await writeFile(plan.partFile, "stale");
    await prepareOutput(plan);
    const ok = await runEncode(args);
    expect(ok.ok).toBe(true);
  }, 60_000);

  it("-protocol_whitelist file still reads ordinary files", async (ctx) => {
    if (!available) return ctx.skip();
    const r = await execa("ffprobe", ["-v", "error", "-protocol_whitelist", "file", src]);
    expect(r.exitCode).toBe(0);
  });
});
