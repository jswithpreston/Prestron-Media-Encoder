/**
 * Real ffmpeg + libx265: segmented encodes of sources whose video does not start at the
 * container start (MPEG-TS start offset with AAC ahead of the video, video delayed behind
 * the audio in Matroska). Segment 0 is encoded without -ss, so its cut must be measured
 * from where its first frame lands; otherwise the boundary keyframe ends up in two
 * segments and the decode test fails on duplicated timestamps. Every source frame must be
 * in the output exactly once and the output must pass verify. Skipped without ffmpeg/libx265.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execa } from "execa";
import { mkdtemp, mkdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ffmpegUsable } from "../../../helpers/ffmpegAvailable.js";
import { buildPlan } from "../../../../src/core/policy/planBuilder.js";
import { probeFile } from "../../../../src/core/probe/index.js";
import { verifyOutput, buildVerifyOptions } from "../../../../src/core/verify/index.js";
import { createSqliteJournalStore } from "../../../../src/core/jobs/sqliteJournalStore.js";
import { createExecaRunner } from "../../../../src/platform/execaRunner.js";
import { runBatch } from "../../../../src/cli/batchRunner.js";
import { _resetForTesting } from "../../../../src/platform/signals.js";
import {
  detectCapabilities,
  type FfmpegCapabilities,
} from "../../../../src/core/ffmpeg/capabilities.js";

const runner = createExecaRunner(120_000);
let caps: FfmpegCapabilities;
let available = false;
let dir = "";

const VIDEO = ["-c:v", "libx264", "-g", "12", "-keyint_min", "12", "-bf", "2"];

const SOURCES: { name: string; file: string; args: string[] }[] = [
  {
    name: "MPEG-TS with a start offset, audio ahead of video",
    file: "Timing Ts (2020).ts",
    // prettier-ignore
    args: [
      "-f", "lavfi", "-i", "testsrc2=d=12:s=160x90:r=12",
      "-f", "lavfi", "-i", "sine=d=12:f=440",
      "-map", "0", "-map", "1", ...VIDEO, "-pix_fmt", "yuv420p", "-c:a", "aac",
    ],
  },
  {
    name: "Matroska with the video delayed behind the audio",
    file: "Timing Delay (2020).mkv",
    // prettier-ignore
    args: [
      "-itsoffset", "0.3", "-f", "lavfi", "-i", "testsrc2=d=12:s=160x90:r=12",
      "-f", "lavfi", "-i", "sine=d=13:f=440",
      "-map", "0", "-map", "1", ...VIDEO, "-pix_fmt", "yuv420p", "-c:a", "aac",
    ],
  },
];

async function frameCount(file: string): Promise<number> {
  // prettier-ignore
  const r = await execa("ffprobe", [
    "-v", "error", "-select_streams", "v:0", "-count_packets",
    "-show_entries", "stream=nb_read_packets", "-of", "csv=p=0", file,
  ]);
  // MPEG-TS adds program sections to the csv output; take the first number.
  return Number(/\d+/.exec(r.stdout)?.[0]);
}

beforeAll(async () => {
  available = ffmpegUsable({ encoders: ["libx265"] });
  if (!available) return;
  caps = await detectCapabilities(runner, "ffmpeg");
  dir = await mkdtemp(join(tmpdir(), "prestron-segtiming-"));
});

afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe("real ffmpeg: segment cuts on offset timelines", () => {
  for (const [i, src] of SOURCES.entries()) {
    it(src.name, { timeout: 180_000 }, async (ctx) => {
      if (!available) return ctx.skip();
      _resetForTesting();
      const root = join(dir, String(i));
      await mkdir(root, { recursive: true });
      const file = join(root, src.file);
      await execa("ffmpeg", ["-v", "error", "-y", ...src.args, file]);

      const info = await probeFile(file, runner);
      const plan = buildPlan(info, { kind: "movie", confidence: 0.9, reasons: [] }, caps, {
        presetOverride: "ultrafast",
        crfOverride: 35,
      });
      const store = createSqliteJournalStore(join(root, "j.db"));
      const points: string[] = [];
      const s = await runBatch({
        store,
        batch: store.createBatch({
          rootPath: root,
          createdAt: Date.now(),
          status: "active",
          optionsJson: "{}",
        }),
        files: [
          {
            plan,
            mediaInfo: info,
            sourceSizeBytes: info.sizeBytes,
            sourceMtimeMs: (await stat(file)).mtimeMs,
          },
        ],
        caps,
        ffmpegPath: "ffmpeg",
        ffprobePath: "ffprobe",
        overwrite: false,
        controller: new AbortController(),
        runner,
        resumable: true,
        segmentSecs: 3,
        checkpointHook: (p) => {
          points.push(p);
        },
      });
      store.close();
      expect(s.results[0]?.status, s.results[0]?.error).toBe("done");
      // The segmented path really ran (no whole-file fallback).
      expect(s.results[0]?.warnings?.join(" ") ?? "").not.toMatch(/not resumable/);
      expect(points).toContain("segment:1:verified");
      expect(points).toContain("mux:done");

      expect(await frameCount(plan.outputFile)).toBe(await frameCount(file));
      const v = await verifyOutput(plan.outputFile, runner, buildVerifyOptions(info, plan));
      expect(v.ok, v.failedCheck).toBe(true);
    });
  }
});
