/**
 * ffprobe helpers for resumable encodes: keyframe candidates around target cut times,
 * a cheap per-segment check, and a file's start time.
 */

import { stat } from "node:fs/promises";
import type { ProcessRunner } from "../ffmpeg/capabilities.js";
import { ffInputGuardArgs, probeFile, toAbsoluteInput } from "../probe/index.js";
import type { EncodePlan } from "../policy/planBuilder.js";
import {
  firstFrameFromProbe,
  formatUs,
  framecrcFirstPtsUs,
  keyframesFromProbe,
  parseSecsToUs,
} from "./plan.js";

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

/** Where segment 0's video starts, on the source and on segment 0's own output timeline. */
export interface SegmentOrigin {
  /** First video frame, µs relative to the container start (the -ss timeline). */
  videoStartUs: number;
  /** Output timestamp ffmpeg gives that frame in an encode without -ss (µs). */
  firstOutUs: number;
}

/**
 * Measure segment 0's origin (see seg0DurationUs): ffprobe reads the first video packets of
 * the source, and ffmpeg passes the first frame through the same mapping and fps mode as
 * the segment encode into framecrc, which prints its output timestamp. Throws when either
 * cannot be determined.
 */
export async function probeSegmentOrigin(
  runner: ProcessRunner,
  ffprobeBinary: string,
  ffmpegBinary: string,
  plan: Pick<EncodePlan, "sourceFile" | "fpsModeFlag" | "fpsModeValue">,
  videoStreamIndex: number | undefined,
  signal?: AbortSignal,
): Promise<SegmentOrigin> {
  const opts = { timeoutMs: 120_000, ...(signal ? { signal } : {}) };
  const src = toAbsoluteInput(plan.sourceFile);
  const p = await runner.run(
    ffprobeBinary,
    [
      "-v",
      "error",
      ...ffInputGuardArgs(),
      "-select_streams",
      videoStreamIndex !== undefined ? String(videoStreamIndex) : "V:0",
      "-read_intervals",
      "%+#32",
      "-show_entries",
      "packet=pts,flags:stream=time_base:format=start_time",
      "-of",
      "json",
      src,
    ],
    opts,
  );
  if (p.exitCode !== 0) throw new Error(`ffprobe first-frame scan failed: ${p.stderr.trim()}`);
  const videoStartUs = firstFrameFromProbe(JSON.parse(p.stdout) as unknown);
  if (videoStartUs === null) throw new Error("ffprobe found no video packet timestamps");

  const f = await runner.run(
    ffmpegBinary,
    [
      "-v",
      "error",
      "-nostdin",
      ...ffInputGuardArgs(),
      "-i",
      src,
      "-map",
      "0:V:0",
      "-an",
      "-sn",
      "-dn",
      plan.fpsModeFlag,
      plan.fpsModeValue,
      "-frames:v",
      "1",
      "-f",
      "framecrc",
      "-",
    ],
    opts,
  );
  const firstOutUs = f.exitCode === 0 ? framecrcFirstPtsUs(f.stdout) : null;
  if (firstOutUs === null)
    throw new Error(`ffmpeg first-frame timestamp failed: ${f.stderr.trim()}`);
  return { videoStartUs, firstOutUs };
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

/** Exact timestamp expectations for a segment (µs, on the segment file's own timeline). */
export interface SegmentSpanExpectation {
  /** Where the first frame must be (±1 ms); omit to skip. */
  firstUs?: number;
  /**
   * Length up to the next boundary: every frame must start more than 2 ms before
   * firstUs + this (Matroska stores ms; a real frame interval is longer than that).
   */
  maxLenUs?: number;
}

export interface SegmentCheck {
  ok: boolean;
  reason?: string;
  sizeBytes?: number;
  /**
   * True when the failure means ffmpeg cut the segment at the wrong frame (a frame
   * missing or duplicated at a boundary): the technique does not work with this ffmpeg
   * or source, so the caller falls back to a whole-file encode instead of failing.
   */
  timing?: boolean;
}

const MS = 1000;

/** min/max packet pts (µs) of the first video stream of a file. */
async function packetSpanUs(
  runner: ProcessRunner,
  ffprobeBinary: string,
  file: string,
): Promise<{ minUs: number; maxUs: number } | null> {
  const r = await runner.run(
    ffprobeBinary,
    [
      "-v",
      "error",
      ...ffInputGuardArgs(),
      "-select_streams",
      "v:0",
      "-show_entries",
      "packet=pts_time",
      "-of",
      "csv=p=0",
      toAbsoluteInput(file),
    ],
    { timeoutMs: 120_000 },
  );
  if (r.exitCode !== 0) return null;
  let minUs = Infinity;
  let maxUs = -Infinity;
  for (const line of r.stdout.split(/\r?\n/)) {
    const t = line.trim().replace(/,$/, "");
    if (t === "" || t === "N/A") continue;
    const us = parseSecsToUs(t);
    minUs = Math.min(minUs, us);
    maxUs = Math.max(maxUs, us);
  }
  return Number.isFinite(minUs) ? { minUs, maxUs } : null;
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
  span?: SegmentSpanExpectation,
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
  if (span && (span.firstUs !== undefined || span.maxLenUs !== undefined)) {
    const s = await packetSpanUs(runner, ffprobeBinary, file);
    if (!s) return { ok: false, reason: "segment-ffprobe-failed" };
    const first = span.firstUs ?? s.minUs;
    if (span.firstUs !== undefined && Math.abs(s.minUs - span.firstUs) > MS) {
      return { ok: false, reason: "segment-start-mismatch", timing: true };
    }
    if (span.maxLenUs !== undefined && s.maxUs > first + span.maxLenUs - 2 * MS) {
      return { ok: false, reason: "segment-boundary-overlap", timing: true };
    }
  }
  return { ok: true, sizeBytes: size };
}
