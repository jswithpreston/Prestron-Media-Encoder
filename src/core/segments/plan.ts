/**
 * Segment planning for resumable encodes (pure, no I/O). See docs/segment-resume.md.
 *
 * All times are integer microseconds relative to the source container start, the
 * timeline that ffmpeg's input `-ss` uses.
 */

import { createHash } from "node:crypto";
import { join } from "node:path";
import type { EncodePlan } from "../policy/planBuilder.js";
import type { MediaInfo } from "../probe/index.js";

/** Default target segment length. */
export const DEFAULT_SEGMENT_SECS = 300;
/** With `resumable: null` (auto), video longer than this is segmented. */
export const RESUMABLE_AUTO_MIN_SECS = 20 * 60;
/** Directory (inside Prestron-Encoded) that holds per-job segment directories. */
export const SEGMENTS_DIR_NAME = ".prestron-segments";

const US = 1_000_000;

export interface SegmentRange {
  idx: number;
  startUs: number;
  endUs: number;
  /** True for the final segment, which is encoded to end of file (no -t). */
  last: boolean;
}

/** Seconds (float) to integer microseconds. */
export function secsToUs(secs: number): number {
  return Math.round(secs * US);
}

/** Integer microseconds as an exact decimal seconds string ("12.000500"). */
export function formatUs(us: number): string {
  const v = Math.max(0, Math.round(us));
  const whole = Math.floor(v / US);
  const frac = v % US;
  return `${String(whole)}.${String(frac).padStart(6, "0")}`;
}

/** Parse "1.234567" (ffprobe start_time) to integer microseconds; 0 when absent/invalid. */
export function parseSecsToUs(s: unknown): number {
  if (typeof s !== "string" && typeof s !== "number") return 0;
  const n = Number(s);
  return Number.isFinite(n) ? Math.round(n * US) : 0;
}

/** Parse "1/90000" into [num, den]; null when invalid. */
function parseTimeBase(tb: unknown): [number, number] | null {
  if (typeof tb !== "string") return null;
  const m = /^(\d+)\/(\d+)$/.exec(tb.trim());
  if (!m) return null;
  const num = Number(m[1]);
  const den = Number(m[2]);
  return num > 0 && den > 0 ? [num, den] : null;
}

/**
 * Keyframe times (µs, relative to the container start, floored so a cut is never later
 * than the keyframe) from `ffprobe -show_entries packet=pts,flags:stream=time_base:
 * format=start_time -of json` output. Sorted and de-duplicated.
 */
export function keyframesFromProbe(json: unknown): number[] {
  if (typeof json !== "object" || json === null) return [];
  const o = json as {
    packets?: { pts?: unknown; flags?: unknown }[];
    streams?: { time_base?: unknown }[];
    format?: { start_time?: unknown };
  };
  const tb = parseTimeBase(o.streams?.[0]?.time_base);
  if (!tb) return [];
  const startUs = parseSecsToUs(o.format?.start_time);
  const out = new Set<number>();
  for (const p of o.packets ?? []) {
    if (typeof p.flags !== "string" || !p.flags.startsWith("K")) continue;
    const pts = typeof p.pts === "number" ? p.pts : Number(p.pts);
    if (!Number.isInteger(pts) || pts < 0) continue;
    // floor(pts * num / den * 1e6) in exact integer maths (BigInt division truncates).
    const us = Number((BigInt(pts) * BigInt(tb[0]) * BigInt(US)) / BigInt(tb[1])) - startUs;
    if (us > 0) out.add(us);
  }
  return [...out].sort((a, b) => a - b);
}

/**
 * First video frame time (µs relative to the container start, floored, never negative) from
 * `ffprobe -read_intervals %+#N -show_entries packet=pts,flags:stream=time_base:
 * format=start_time -of json` output: the smallest pts of the first packets (B-frames are
 * stored out of order), ignoring packets flagged for discard. Null when unknown.
 */
export function firstFrameFromProbe(json: unknown): number | null {
  if (typeof json !== "object" || json === null) return null;
  const o = json as {
    packets?: { pts?: unknown; flags?: unknown }[];
    streams?: { time_base?: unknown }[];
    format?: { start_time?: unknown };
  };
  const tb = parseTimeBase(o.streams?.[0]?.time_base);
  if (!tb) return null;
  let min: bigint | null = null;
  for (const p of o.packets ?? []) {
    if (typeof p.flags === "string" && p.flags.includes("D")) continue;
    const pts = typeof p.pts === "number" ? p.pts : Number(p.pts);
    if (!Number.isInteger(pts)) continue;
    const v = BigInt(pts);
    if (min === null || v < min) min = v;
  }
  if (min === null) return null;
  const abs = (min * BigInt(tb[0]) * BigInt(US)) / BigInt(tb[1]);
  // BigInt division truncates toward zero; floor for negative values.
  const floored = abs * BigInt(tb[1]) > min * BigInt(tb[0]) * BigInt(US) ? abs - 1n : abs;
  return Math.max(0, Number(floored) - parseSecsToUs(o.format?.start_time));
}

/**
 * Presentation time (µs) of the first output frame in `ffmpeg ... -frames:v 1 -f framecrc -`
 * output: the first data line of stream 0, in the `#tb 0: num/den` time base. Null when the
 * output cannot be parsed.
 */
export function framecrcFirstPtsUs(text: string): number | null {
  const tbm = /^#tb 0: (\d+)\/(\d+)\s*$/m.exec(text);
  if (!tbm) return null;
  const num = Number(tbm[1]);
  const den = Number(tbm[2]);
  if (!(num > 0 && den > 0)) return null;
  const line = /^0,\s*(-?\d+),/m.exec(text);
  if (!line) return null;
  return Math.round((Number(line[1]) * num * US) / den);
}

/**
 * Kept below the next boundary by this much when segment 0's `-t` is derived from measured
 * timestamps, so a 1 µs rounding difference can never pull the boundary keyframe in. Far
 * below any real frame interval (1 ms = 1000 fps).
 */
export const SEG0_CUT_MARGIN_US = 1000;

/**
 * Output duration (`-t`, µs) of segment 0, which is encoded without -ss.
 *
 * ffmpeg puts segment 0's frames on the encoder time base (1/fps) counted from the
 * container start, so when the video starts a fraction of a frame after the container
 * start (AAC priming in Matroska, MPEG-TS start offsets) every timestamp is rounded, and a
 * `-t` measured from the container start (`endUs`) can let the boundary keyframe in as an
 * extra frame (it is then in segments 0 and 1). Measuring from where the first frame
 * actually lands on that timeline (`firstOutUs`) avoids that:
 * `firstOutUs + (endUs - videoStartUs)` is the boundary frame's own output time.
 */
export function seg0DurationUs(endUs: number, videoStartUs: number, firstOutUs: number): number {
  return Math.max(1, firstOutUs + (endUs - videoStartUs) - SEG0_CUT_MARGIN_US);
}

/** Target cut times (µs) for a file of `durationUs`, one per `targetUs` step. */
export function targetTimes(durationUs: number, targetUs: number): number[] {
  const out: number[] = [];
  if (targetUs <= 0) return out;
  for (let t = targetUs; t < durationUs - targetUs / 2; t += targetUs) out.push(t);
  return out;
}

/**
 * Choose segment boundaries from keyframe candidates: for every target time the closest
 * candidate that is at least half a segment after the previous boundary and at least half
 * a segment before the end. Returns the segment ranges (a single range = not worth
 * segmenting).
 */
export function planSegments(
  candidatesUs: readonly number[],
  durationUs: number,
  targetUs: number,
): SegmentRange[] {
  const minGap = Math.max(1, Math.floor(targetUs / 2));
  const sorted = [...new Set(candidatesUs)].filter((c) => c > 0).sort((a, b) => a - b);
  const bounds: number[] = [];
  let prev = 0;
  for (const t of targetTimes(durationUs, targetUs)) {
    let best: number | null = null;
    for (const c of sorted) {
      if (c < prev + minGap || c > durationUs - minGap) continue;
      if (best === null || Math.abs(c - t) < Math.abs(best - t)) best = c;
    }
    if (best === null || best <= prev) continue;
    bounds.push(best);
    prev = best;
  }
  const starts = [0, ...bounds];
  return starts.map((startUs, idx) => {
    const next = starts[idx + 1];
    return {
      idx,
      startUs,
      endUs: next ?? Math.max(startUs, durationUs),
      last: next === undefined,
    };
  });
}

/**
 * Whether a file should take the segmented (resumable) path.
 * `resumable`: true/false from the flags, null = auto (video longer than 20 minutes).
 * Audio-only outputs and copy plans are never segmented.
 */
export function shouldSegment(
  plan: Pick<EncodePlan, "mediaClass" | "videoAction">,
  mediaInfo: Pick<MediaInfo, "durationSecs" | "mediaClass">,
  resumable: boolean | null | undefined,
): boolean {
  if (plan.mediaClass === "audio" || mediaInfo.mediaClass === "audio") return false;
  if (plan.videoAction !== "encode") return false;
  if (!(mediaInfo.durationSecs > 0)) return false;
  if (resumable === false) return false;
  if (resumable === true) return true;
  return mediaInfo.durationSecs > RESUMABLE_AUTO_MIN_SECS;
}

/** Everything that changes the segment bitstream, plus the source identity. */
export function segmentFingerprint(
  plan: Pick<EncodePlan, "profile" | "extraVideoArgs" | "fpsModeFlag" | "fpsModeValue">,
  source: { sizeBytes: number; mtimeMs: number; videoStreamIndex?: number | undefined },
  segmentSecs: number,
): string {
  const material = JSON.stringify({
    // v2: segment 0 is cut from measured timestamps (seg0DurationUs).
    v: 2,
    codec: plan.profile.codec,
    crf: plan.profile.crf,
    preset: plan.profile.preset,
    pixFmt: plan.profile.pixFmt,
    x265Params: plan.profile.x265Params ?? null,
    extra: plan.extraVideoArgs ?? [],
    fps: [plan.fpsModeFlag, plan.fpsModeValue],
    stream: source.videoStreamIndex ?? null,
    segmentSecs,
    size: source.sizeBytes,
    mtime: Math.round(source.mtimeMs),
  });
  return createHash("sha256").update(material).digest("hex").slice(0, 32);
}

/** `<Prestron-Encoded>/.prestron-segments/<jobId>` */
export function segmentDirFor(outputDir: string, jobId: string): string {
  return join(outputDir, SEGMENTS_DIR_NAME, jobId);
}

/** File name of a verified segment ("seg-0003.mkv"); the temporary file adds ".part". */
export function segmentFileName(idx: number): string {
  return `seg-${String(idx).padStart(4, "0")}.mkv`;
}
