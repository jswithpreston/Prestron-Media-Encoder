/**
 * ffprobe helpers for resumable encodes: keyframe candidates around target cut times,
 * a cheap per-segment check, and a file's start time.
 */

import { stat } from "node:fs/promises";
import type { ProcessRunner } from "../ffmpeg/capabilities.js";
import { ffInputGuardArgs, probeFile, toAbsoluteInput } from "../probe/index.js";
import { formatUs, keyframesFromProbe, parseSecsToUs } from "./plan.js";

/**
 * Keyframe candidates (µs relative to the container start) near each target time. Reads a
 * few packets after a seek to every target instead of demuxing the whole file.
 */
export async function probeKeyframeCandidates(
  runner: ProcessRunner,
  ffprobeBinary: string,
  sourceFile: string,
  videoStreamIndex: number | undefined,
  targetsUs: readonly number[],
  signal?: AbortSignal,
): Promise<number[]> {
  if (targetsUs.length === 0) return [];
  const intervals = targetsUs.map((t) => `${formatUs(t)}%+#12`).join(",");
  const r = await runner.run(
    ffprobeBinary,
    [
      "-v",
      "error",
      ...ffInputGuardArgs(),
      "-select_streams",
      videoStreamIndex !== undefined ? String(videoStreamIndex) : "V:0",
      "-read_intervals",
      intervals,
      "-show_entries",
      "packet=pts,flags:stream=time_base:format=start_time",
      "-of",
      "json",
      toAbsoluteInput(sourceFile),
    ],
    { timeoutMs: 120_000, ...(signal ? { signal } : {}) },
  );
  if (r.exitCode !== 0) throw new Error(`ffprobe keyframe scan failed: ${r.stderr.trim()}`);
  return keyframesFromProbe(JSON.parse(r.stdout) as unknown);
}

/** Container start time of a file in µs (0 when unknown). */
export async function probeStartUs(
  runner: ProcessRunner,
  ffprobeBinary: string,
  file: string,
): Promise<number> {
  const r = await runner.run(
    ffprobeBinary,
    [
      "-v",
      "error",
      ...ffInputGuardArgs(),
      "-show_entries",
      "format=start_time",
      "-of",
      "csv=p=0",
      toAbsoluteInput(file),
    ],
    { timeoutMs: 30_000 },
  );
  if (r.exitCode !== 0) throw new Error(`ffprobe start_time failed: ${r.stderr.trim()}`);
  return Math.max(0, parseSecsToUs(r.stdout.trim()));
}

export interface SegmentCheck {
  ok: boolean;
  reason?: string;
  sizeBytes?: number;
}

/**
 * Cheap check of an encoded segment: non-empty, probes, has video, and its duration is
 * within max(1 s, 2 %) of the expected length. The full decode test runs once on the
 * final muxed file.
 */
export async function verifySegment(
  runner: ProcessRunner,
  ffprobeBinary: string,
  file: string,
  expectedSecs: number,
): Promise<SegmentCheck> {
  let size: number;
  try {
    size = (await stat(file)).size;
  } catch {
    return { ok: false, reason: "segment-missing" };
  }
  if (size === 0) return { ok: false, reason: "segment-empty" };
  let info;
  try {
    info = await probeFile(file, runner, { ffprobeBinary });
  } catch {
    return { ok: false, reason: "segment-ffprobe-failed" };
  }
  if (info.video.codec === "unknown" || info.video.codec === "none") {
    return { ok: false, reason: "segment-no-video" };
  }
  const tol = Math.max(1, expectedSecs * 0.02);
  if (expectedSecs > 0 && Math.abs(info.durationSecs - expectedSecs) > tol) {
    return { ok: false, reason: "segment-duration-mismatch" };
  }
  return { ok: true, sizeBytes: size };
}
