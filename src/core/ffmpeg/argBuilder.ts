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

const INPUT_PREFIX = ["-hide_banner", "-nostdin", "-nostats", "-loglevel", "warning", "-n"];

/** `-c:a <codec> [-b:a Nk] [codec-specific]` for a transcoded audio recipe. */
export function audioCodecArgs(a: NonNullable<EncodePlan["audio"]>): string[] {
  const out = ["-c:a", a.codec];
  if (a.codec === "flac") out.push("-compression_level", "8");
  if (a.codec === "libopus") out.push("-vbr", "on");
  if (a.bitrateKbps !== undefined && a.codec !== "flac") {
    out.push("-b:a", `${String(a.bitrateKbps)}k`);
  }
  return out;
}

/**
 * `-disposition:a:N default|0` for a plan that picked a new default audio track.
 * Only the new default and tracks that lose their default flag get a disposition, so other
 * flags (forced, comment, ...) on untouched tracks survive. Works on ffmpeg >= 4.4.
 */
export function audioDispositionArgs(plan: Pick<EncodePlan, "audioStreams">): string[] {
  const out: string[] = [];
  (plan.audioStreams ?? []).forEach((a, i) => {
    if (a.disposition === "default") out.push(`-disposition:a:${String(i)}`, "default");
    else if (a.disposition === "clear") out.push(`-disposition:a:${String(i)}`, "0");
  });
  return out;
}

/** Branding tags (`-metadata comment=... encoding_tool=...`) the source does not already carry. */
export function brandingArgs(
  plan: Pick<EncodePlan, "brandingEnabled" | "brandingSkipTags">,
): string[] {
  if (!plan.brandingEnabled) return [];
  const skip = new Set(plan.brandingSkipTags ?? []);
  const out: string[] = [];
  if (!skip.has("comment")) out.push("-metadata", `comment=${BRANDING}`);
  if (!skip.has("encoding_tool")) out.push("-metadata", `encoding_tool=${BRANDING}`);
  return out;
}

/**
 * Encoder arguments for output video stream 0 of an encode plan:
 * `-c:v:0 <codec> -crf N -preset P -pix_fmt F [-x265-params ..] [colour args] <fps mode>`.
 * Shared by the whole-file encode and the per-segment encode (docs/segment-resume.md).
 */
export function videoEncodeArgs(
  plan: Pick<EncodePlan, "profile" | "extraVideoArgs" | "fpsModeFlag" | "fpsModeValue">,
): string[] {
  const out = ["-c:v:0", plan.profile.codec, "-crf", String(plan.profile.crf)];
  out.push("-preset", plan.profile.preset, "-pix_fmt", plan.profile.pixFmt);
  if (plan.profile.x265Params) out.push("-x265-params", plan.profile.x265Params);
  if (plan.extraVideoArgs) out.push(...plan.extraVideoArgs);
  out.push(plan.fpsModeFlag, plan.fpsModeValue);
  return out;
}

/**
 * Audio-only output (music): first audio stream, optional cover art as an attached picture,
 * tags mapped from the source, no video/subtitle/attachment streams.
 *   ... -i <src> -map 0:a:0 [-map 0:<cover>] -map_metadata 0 (or 0:s:a:0 for Ogg sources)
 *   -c:a <codec> [-b:a Nk] [-c:v:0 copy -disposition:v:0 attached_pic | -vn] -f <muxer> <partFile>
 */
function buildAudioArgs(plan: EncodePlan): string[] {
  const args: string[] = [
    ...INPUT_PREFIX,
    "-protocol_whitelist",
    "file",
    "-i",
    resolve(plan.sourceFile),
    "-map",
    "0:a:0",
  ];
  const cover = plan.copyVideoStreams?.[0];
  if (cover) args.push("-map", `0:${String(cover.index)}`);
  // Ogg sources keep their tags on the audio stream: copy those into the output's tags.
  args.push("-map_metadata", plan.tagsFromAudioStream ? "0:s:a:0" : "0", "-map_chapters", "-1");
  args.push(...audioCodecArgs(plan.audio ?? { codec: "libopus", outputCodec: "opus" }));
  if (cover) {
    args.push("-c:v:0", "copy", "-disposition:v:0", "attached_pic");
  } else {
    args.push("-vn");
  }
  args.push(...brandingArgs(plan));
  args.push("-f", plan.audio?.muxer ?? "opus", plan.partFile);
  return args;
}

/**
 * Build the ffmpeg argument array for an encode plan.
 *
 * Argument order:
 *   -hide_banner -nostdin -nostats -loglevel warning -n
 *   -protocol_whitelist file -i <absolute sourceFile>
 *   -map 0:V:0                    (primary real video; attached pictures excluded)
 *   [-map 0:<n> ...]              (cover art / extra video streams, copied)
 *   -map 0:a? | -map 0:<n> ...    (all audio, or the plan's audioStreams in order)
 *   -map 0:<n> ... | -map 0:s?    (subtitles, per-stream when the plan has subtitleActions)
 *   -map 0:t?                     (attachments, optional)
 *   -map_chapters 0  -map_metadata 0
 *   -c:a copy  -c:s[:N] ...  -c:t copy
 *   -c:v:0 <encoder|copy> [encode args]  -c:v:K copy [-disposition:v:K attached_pic]
 *   [-disposition:a:N default|0   (when the plan picked a new default audio track)]
 *   [-metadata comment=... -metadata encoding_tool=...  (only tags the source lacks)]
 *   -f matroska
 *   <partFile>
 */
export function buildArgs(plan: EncodePlan, _caps: FfmpegCapabilities): string[] {
  if (plan.mediaClass === "audio") return buildAudioArgs(plan);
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

  const audioSel = plan.audioStreams;
  if (audioSel) {
    for (const a of audioSel) args.push("-map", `0:${String(a.sourceIndex)}`);
  } else {
    args.push("-map", "0:a?");
  }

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
  if (plan.audio) args.push(...audioCodecArgs(plan.audio));
  else args.push("-c:a", "copy");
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
    args.push(...videoEncodeArgs(plan));
  } else {
    args.push("-c:v:0", "copy");
  }
  copyVideo.forEach((v, i) => {
    const outIdx = String(i + 1);
    args.push(`-c:v:${outIdx}`, "copy");
    if (v.attachedPic) args.push(`-disposition:v:${outIdx}`, "attached_pic");
  });

  args.push(...audioDispositionArgs(plan));
  args.push(...brandingArgs(plan));

  args.push("-f", "matroska", plan.partFile);

  return args;
}
