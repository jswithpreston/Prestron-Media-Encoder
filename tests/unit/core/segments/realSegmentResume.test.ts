/**
 * Real ffmpeg + libx265: a short generated clip with audio, subtitles, chapters and an
 * attachment is encoded (a) in one pass and (b) as tiny resumable segments with an abort
 * after two segments followed by a resume. The resumed output must match the clean one in
 * duration, stream counts and frame count, and pass verify. Skipped without ffmpeg/libx265.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execa } from "execa";
import { mkdtemp, mkdir, writeFile, rm, readdir, stat, rename } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ffmpegUsable } from "../../../helpers/ffmpegAvailable.js";
import { buildPlan } from "../../../../src/core/policy/planBuilder.js";
import { probeFile, type MediaInfo } from "../../../../src/core/probe/index.js";
import { verifyOutput, buildVerifyOptions } from "../../../../src/core/verify/index.js";
import { createSqliteJournalStore } from "../../../../src/core/jobs/sqliteJournalStore.js";
import { recoverFolder } from "../../../../src/core/jobs/recovery.js";
import { createExecaRunner } from "../../../../src/platform/execaRunner.js";
import { runBatch, type RunFile } from "../../../../src/cli/batchRunner.js";
import { _resetForTesting } from "../../../../src/platform/signals.js";
import {
  detectCapabilities,
  type FfmpegCapabilities,
} from "../../../../src/core/ffmpeg/capabilities.js";
import type { JournalStore } from "../../../../src/core/jobs/journalStore.js";

const runner = createExecaRunner(120_000);
// Detected from the real binary: the fps-mode flag (and segment support) depend on the version.
let caps: FfmpegCapabilities;

let available = false;
let dir = "";

async function makeSource(folder: string): Promise<string> {
  await mkdir(folder, { recursive: true });
  await writeFile(
    join(folder, "a.srt"),
    "1\n00:00:01,000 --> 00:00:03,000\nhello\n\n2\n00:00:07,000 --> 00:00:09,000\nworld\n",
  );
  await writeFile(
    join(folder, "meta.txt"),
    ";FFMETADATA1\ntitle=Segment Test\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=6000\ntitle=One\n" +
      "[CHAPTER]\nTIMEBASE=1/1000\nSTART=6000\nEND=12000\ntitle=Two\n",
  );
  await writeFile(join(folder, "font.ttf"), "not really a font");
  const src = join(folder, "Segment Test (2020).mkv");
  // prettier-ignore
  await execa("ffmpeg", [
    "-v", "error", "-y",
    "-f", "lavfi", "-i", "testsrc2=d=12:s=160x90:r=12",
    "-f", "lavfi", "-i", "sine=d=12:f=440",
    "-i", join(folder, "a.srt"),
    "-i", join(folder, "meta.txt"),
    "-map", "0", "-map", "1", "-map", "2", "-map_metadata", "3", "-map_chapters", "3",
    "-c:v", "libx264", "-g", "12", "-keyint_min", "12", "-bf", "2", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-c:s", "srt",
    "-attach", join(folder, "font.ttf"), "-metadata:s:t", "mimetype=application/x-truetype-font",
    "-metadata:s:a:0", "language=eng",
    src,
  ]);
  return src;
}

async function runFileFor(src: string): Promise<{ file: RunFile; info: MediaInfo }> {
  const info = await probeFile(src, runner);
  const plan = buildPlan(info, { kind: "movie", confidence: 0.9, reasons: [] }, caps, {
    presetOverride: "ultrafast",
    crfOverride: 35,
  });
  const st = await stat(src);
  return {
    info,
    file: { plan, mediaInfo: info, sourceSizeBytes: info.sizeBytes, sourceMtimeMs: st.mtimeMs },
  };
}

function newBatch(store: JournalStore, root: string) {
  return store.createBatch({
    rootPath: root,
    createdAt: Date.now(),
    status: "active",
    optionsJson: "{}",
  });
}

async function frameCount(file: string): Promise<number> {
  const r = await execa("ffprobe", [
    "-v",
    "error",
    "-select_streams",
    "v:0",
    "-count_packets",
    "-show_entries",
    "stream=nb_read_packets",
    "-of",
    "csv=p=0",
    file,
  ]);
  return Number(r.stdout.trim());
}

beforeAll(async () => {
  available = ffmpegUsable({ encoders: ["libx265"] });
  if (!available) return;
  caps = await detectCapabilities(runner, "ffmpeg");
  dir = await mkdtemp(join(tmpdir(), "prestron-segreal-"));
});

afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe("real ffmpeg: segmented encode, abort, resume", () => {
  it("resumed output matches a clean whole-file encode", { timeout: 180_000 }, async (ctx) => {
    if (!available) return ctx.skip();
    _resetForTesting();

    // --- (a) clean whole-file encode ---
    const cleanRoot = join(dir, "clean");
    const cleanSrc = await makeSource(cleanRoot);
    const clean = await runFileFor(cleanSrc);
    const store1 = createSqliteJournalStore(join(dir, "clean.db"));
    const s1 = await runBatch({
      store: store1,
      batch: newBatch(store1, cleanRoot),
      files: [clean.file],
      caps,
      ffmpegPath: "ffmpeg",
      ffprobePath: "ffprobe",
      overwrite: false,
      controller: new AbortController(),
      runner,
      resumable: false,
    });
    store1.close();
    expect(s1.results[0]?.status, s1.results[0]?.error).toBe("done");
    const cleanOut = clean.file.plan.outputFile;

    // --- (b) segmented encode, aborted when segment 2 is about to start ---
    const segRoot = join(dir, "seg");
    await mkdir(segRoot, { recursive: true });
    const segSrc = join(segRoot, "Segment Test (2020).mkv");
    await rename(cleanSrc, segSrc); // identical bytes
    const seg = await runFileFor(segSrc);
    const dbPath = join(dir, "seg.db");
    const storeA = createSqliteJournalStore(dbPath);
    const batch = newBatch(storeA, segRoot);
    const controller = new AbortController();
    const points: string[] = [];
    const s2 = await runBatch({
      store: storeA,
      batch,
      files: [seg.file],
      caps,
      ffmpegPath: "ffmpeg",
      ffprobePath: "ffprobe",
      overwrite: false,
      controller,
      runner,
      resumable: true,
      segmentSecs: 3,
      checkpointHook: (p) => {
        points.push(p);
        if (p === "segment:2:start") controller.abort();
      },
    });
    expect(s2.results[0]?.status).toBe("interrupted");
    const job = storeA.findJobBySourcePath(segSrc);
    expect(job?.state).toBe("interrupted");
    const segsAfterAbort = storeA.getJobSegments(job?.id ?? "");
    expect(segsAfterAbort.length).toBeGreaterThanOrEqual(3);
    expect(segsAfterAbort.map((s) => s.state).slice(0, 3)).toEqual([
      "verified",
      "verified",
      "pending",
    ]);
    const segDir = join(seg.file.plan.estimatedOutputDir, ".prestron-segments", job?.id ?? "");
    expect((await readdir(segDir)).filter((f) => f.endsWith(".mkv"))).toHaveLength(2);
    storeA.close();

    // --- resume in a "new process": fresh store, recovery, run again ---
    _resetForTesting();
    const storeB = createSqliteJournalStore(dbPath);
    const rec = await recoverFolder(storeB, segRoot, { keepVerifiableParts: true });
    expect(rec.resumableJobs).toHaveLength(1);
    expect(rec.resumableJobs[0]?.verified).toBe(2);
    expect(rec.segmentDirsRemoved).toEqual([]);
    const resumedPoints: string[] = [];
    const s3 = await runBatch({
      store: storeB,
      batch: storeB.getActiveBatch(segRoot) ?? batch,
      files: [seg.file],
      caps,
      ffmpegPath: "ffmpeg",
      ffprobePath: "ffprobe",
      overwrite: false,
      controller: new AbortController(),
      runner,
      resumable: true,
      segmentSecs: 3,
      checkpointHook: (p) => {
        resumedPoints.push(p);
      },
    });
    expect(s3.results[0]?.status, s3.results[0]?.error).toBe("done");
    expect(s3.results[0]?.notes?.join(" ")).toMatch(/reused 2 of/);
    expect(s3.results[0]?.warnings?.join(" ") ?? "").not.toMatch(/reused/);
    // segments 0 and 1 were not encoded again
    expect(resumedPoints).not.toContain("segment:0:start");
    expect(resumedPoints).not.toContain("segment:1:start");
    expect(resumedPoints).toContain("segment:2:start");
    expect(resumedPoints).toContain("mux:done");
    // checkpoints are gone after promote
    await expect(stat(segDir)).rejects.toThrow();
    expect(storeB.getJobSegments(job?.id ?? "")).toEqual([]);
    storeB.close();

    // --- compare with the clean encode ---
    const resumedOut = seg.file.plan.outputFile;
    const a = await probeFile(cleanOut, runner);
    const b = await probeFile(resumedOut, runner);
    expect(b.video.codec).toBe("hevc");
    expect(Math.abs(b.durationSecs - a.durationSecs)).toBeLessThan(0.1);
    expect(b.audio.length).toBe(a.audio.length);
    expect(b.audio[0]?.language).toBe("eng");
    expect(b.subtitles.length).toBe(a.subtitles.length);
    expect(b.attachmentCount).toBe(a.attachmentCount);
    expect(b.chapterCount).toBe(2);
    expect(b.chapterCount).toBe(a.chapterCount);
    expect(b.tags["title"] ?? b.tags["TITLE"]).toBe("Segment Test");
    expect(await frameCount(resumedOut)).toBe(await frameCount(cleanOut));

    const v = await verifyOutput(resumedOut, runner, buildVerifyOptions(seg.info, seg.file.plan));
    expect(v.ok, v.failedCheck).toBe(true);
  });
});
