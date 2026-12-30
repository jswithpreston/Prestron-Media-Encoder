/**
 * ffmpeg argument builders for segment encodes and the final concat mux (pure).
 * See docs/segment-resume.md for the reasoning behind every flag.
 */

import { resolve } from "node:path";
import type { EncodePlan } from "../policy/planBuilder.js";
import {
  audioCodecArgs,
  audioDispositionArgs,
  brandingArgs,
  videoEncodeArgs,
} from "../ffmpeg/argBuilder.js";
import { formatUs, type SegmentRange } from "./plan.js";

const PREFIX = ["-hide_banner", "-nostdin", "-nostats", "-loglevel", "warning", "-n"];

/**
 * Video-only encode of one segment: `[-ss start] -i src -map <video> ... [-t len] out`.
 * Segment 0 has no -ss (same start handling as the whole-file encode); the last segment
 * has no -t (encodes to end of file). `durationUs` overrides the -t length (segment 0 uses
 * seg0DurationUs, measured from where its first frame lands). The output path must be the
 * last argument.
 */
export function buildSegmentArgs(
  plan: EncodePlan,
  seg: Pick<SegmentRange, "idx" | "startUs" | "endUs" | "last">,
  outPath: string,
  durationUs?: number,
): string[] {
  const args = [...PREFIX, "-protocol_whitelist", "file"];
  if (seg.idx > 0) args.push("-ss", formatUs(seg.startUs));
  args.push("-i", resolve(plan.sourceFile));
  args.push("-map", "0:V:0", "-an", "-sn", "-dn", "-map_metadata", "-1", "-map_chapters", "-1");
  args.push(...videoEncodeArgs(plan));
  if (!seg.last) args.push("-t", formatUs(durationUs ?? seg.endUs - seg.startUs));
  args.push("-f", "matroska", outPath);
  return args;
}

/**
 * Concat-demuxer list with relative names (safe mode stays on) and exact durations.
 * `firstStartUs` is where segment 0's first frame is on the source timeline (the video
 * start relative to the container start), subtracted from its duration because the demuxer
 * rebases segment 0 to zero (the mux adds its output start back with -itsoffset).
 */
export function buildConcatList(
  segments: readonly (Pick<SegmentRange, "startUs" | "endUs" | "last"> & { fileName: string })[],
  firstStartUs: number,
): string {
  const lines = ["ffconcat version 1.0"];
  segments.forEach((s, i) => {
    if (!/^[A-Za-z0-9._-]+$/.test(s.fileName)) {
      throw new Error(`Unsafe segment file name: ${s.fileName}`);
    }
    lines.push(`file '${s.fileName}'`);
    if (!s.last) {
      const start = i === 0 ? Math.min(firstStartUs, s.endUs) : s.startUs;
      lines.push(`duration ${formatUs(s.endUs - start)}`);
    }
  });
  return lines.join("\n") + "\n";
}

/**
 * `-map` arguments for the source's audio (input 1). Kept separate so a plan-selected audio
 * track list can replace the blanket `1:a?` mapping in one place.
 */
export function muxAudioMapArgs(plan: EncodePlan): string[] {
  const sel = plan.audioStreams;
  if (!sel) return ["-map", "1:a?"];
  return sel.flatMap((a) => ["-map", `1:${String(a.sourceIndex)}`]);
}

/**
 * Final mux: concatenated video (input 0) + everything else mapped ONCE from the source
 * (input 1) with the same rules as buildArgs. Output is plan.partFile (last argument).
 */
export function buildMuxArgs(plan: EncodePlan, listPath: string, firstStartUs: number): string[] {
  const args = [...PREFIX, "-protocol_whitelist", "file"];
  if (firstStartUs > 0) args.push("-itsoffset", formatUs(firstStartUs));
  args.push("-f", "concat", "-i", resolve(listPath));
  args.push("-protocol_whitelist", "file", "-i", resolve(plan.sourceFile));

  args.push("-map", "0:v:0");
  const copyVideo = plan.copyVideoStreams ?? [];
  for (const v of copyVideo) args.push("-map", `1:${String(v.index)}`);
  args.push(...muxAudioMapArgs(plan));
  const keptSubs = plan.subtitleActions?.filter((a) => a.action !== "drop");
  if (keptSubs) {
    for (const sub of keptSubs) args.push("-map", `1:${String(sub.sourceIndex)}`);
  } else {
    args.push("-map", "1:s?");
  }
  args.push("-map", "1:t?");
  args.push("-map_chapters", "1", "-map_metadata", "1");
  // No per-stream -map_metadata here: an explicit stream mapping turns off ffmpeg's
  // automatic per-stream tag copy for every stream (attachments then lose their filename
  // and the mux fails). The video stream keeps the segments' own tags (encoder=libx265).

  if (plan.audio) args.push(...audioCodecArgs(plan.audio));
  else args.push("-c:a", "copy");
  args.push(...audioDispositionArgs(plan));
  if (keptSubs) {
    keptSubs.forEach((sub, n) => {
      const codec = sub.action === "convert" ? (sub.outputCodec ?? "srt") : "copy";
      args.push(`-c:s:${String(n)}`, codec);
    });
  } else {
    args.push("-c:s", "copy");
  }
  args.push("-c:t", "copy", "-c:v:0", "copy");
  copyVideo.forEach((v, i) => {
    const outIdx = String(i + 1);
    args.push(`-c:v:${outIdx}`, "copy");
    if (v.attachedPic) args.push(`-disposition:v:${outIdx}`, "attached_pic");
  });
  args.push(...brandingArgs(plan));
  args.push("-f", "matroska", plan.partFile);
  return args;
}
