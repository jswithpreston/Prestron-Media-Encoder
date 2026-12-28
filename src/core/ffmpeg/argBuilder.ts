/**
 * FFmpeg argument builder — pure function, no side effects, no I/O.
 *
 * Takes an EncodePlan and returns the exact string[] to pass to ffmpeg via
 * execa. Every element is a separate arg; no shell interpolation is needed.
 */

import { resolve } from "node:path";
import type { EncodePlan } from "../policy/planBuilder.js";
import type { FfmpegCapabilities } from "./capabilities.js";

const BRANDING = "Encoded by PrestonCash";

/**
 * Build the ffmpeg argument array for an encode plan.
 *
 * Argument order:
 *   -hide_banner -nostdin -nostats -loglevel warning -n
 *   -protocol_whitelist file -i <absolute sourceFile>
 *   -map 0:V:0                    (primary real video; attached pictures excluded)
 *   [-map 0:<n> ...]              (cover art / extra video streams, copied)
 *   -map 0:a?                     (all audio, optional)
 *   -map 0:<n> ... | -map 0:s?    (subtitles, per-stream when the plan has subtitleActions)
 *   -map 0:t?                     (attachments, optional)
 *   -map_chapters 0  -map_metadata 0
 *   -c:a copy  -c:s[:N] ...  -c:t copy
 *   -c:v:0 <encoder|copy> [encode args]  -c:v:K copy [-disposition:v:K attached_pic]
 *   [-metadata comment=... -metadata encoding_tool=...  (only tags the source lacks)]
 *   -f matroska
 *   <partFile>
 */
export function buildArgs(plan: EncodePlan, _caps: FfmpegCapabilities): string[] {
  const args: string[] = [
    "-hide_banner",
    "-nostdin",
    "-nostats",
    "-loglevel",
    "warning",
    "-n",
    // Restrict inputs to the plain file protocol (disguised playlists cannot reach the network)
    "-protocol_whitelist",
    "file",
    "-i",
    resolve(plan.sourceFile),
  ];

  // Primary video: the first real video stream (capital V excludes attached pictures).
  args.push("-map", "0:V:0");

  // Cover art / extra video streams are copied, never re-encoded.
  const copyVideo = plan.copyVideoStreams ?? [];
  for (const v of copyVideo) {
    args.push("-map", `0:${String(v.index)}`);
  }

  args.push("-map", "0:a?");

  const subActions = plan.subtitleActions;
  const keptSubs = subActions?.filter((a) => a.action !== "drop");
  if (keptSubs) {
    for (const sub of keptSubs) args.push("-map", `0:${String(sub.sourceIndex)}`);
  } else {
    args.push("-map", "0:s?");
  }

  args.push("-map", "0:t?");
  args.push("-map_chapters", "0", "-map_metadata", "0");

  // Non-video streams are copied untouched (subtitles converted per stream where needed).
  args.push("-c:a", "copy");
  if (keptSubs) {
    keptSubs.forEach((sub, n) => {
      const codec = sub.action === "convert" ? (sub.outputCodec ?? "srt") : "copy";
      args.push(`-c:s:${String(n)}`, codec);
    });
  } else {
    args.push("-c:s", "copy");
  }
  args.push("-c:t", "copy");

  // Output video stream 0 is the primary stream: the encoder (encode) or copy.
  if (plan.videoAction === "encode") {
    args.push("-c:v:0", plan.profile.codec, "-crf", String(plan.profile.crf));
    args.push("-preset", plan.profile.preset, "-pix_fmt", plan.profile.pixFmt);
    if (plan.profile.x265Params) {
      args.push("-x265-params", plan.profile.x265Params);
    }
    if (plan.extraVideoArgs) args.push(...plan.extraVideoArgs);
    args.push(plan.fpsModeFlag, plan.fpsModeValue);
  } else {
    args.push("-c:v:0", "copy");
  }
  copyVideo.forEach((v, i) => {
    const outIdx = String(i + 1);
    args.push(`-c:v:${outIdx}`, "copy");
    if (v.attachedPic) args.push(`-disposition:v:${outIdx}`, "attached_pic");
  });

  if (plan.brandingEnabled) {
    const skip = new Set(plan.brandingSkipTags ?? []);
    if (!skip.has("comment")) args.push("-metadata", `comment=${BRANDING}`);
    if (!skip.has("encoding_tool")) args.push("-metadata", `encoding_tool=${BRANDING}`);
  }

  args.push("-f", "matroska", plan.partFile);

  return args;
}
