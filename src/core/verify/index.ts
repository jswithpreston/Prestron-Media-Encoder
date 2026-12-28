/**
 * Output verifier — validates an encoded .part file before it is promoted
 * to the final output path.
 *
 * Runs a series of checks in order and returns on the first failure so the
 * caller can report precisely which check failed.
 */

import { stat } from "node:fs/promises";
import { probeFile, ffInputGuardArgs, toAbsoluteInput, type ChapterInfo } from "../probe/index.js";
import type { ProcessRunner } from "../ffmpeg/capabilities.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface VerifyOptions {
  /** Source file duration in seconds (from ffprobe). */
  sourceDurationSecs: number;
  /** Number of audio streams in the source. */
  sourceAudioCount: number;
  /** Number of subtitle streams in the source. */
  sourceSubtitleCount: number;
  /** Number of chapters in the source. */
  sourceChapterCount: number;
  /** Optional source chapters with timestamps for tolerance checking. */
  sourceChapters?: ChapterInfo[] | undefined;
  /** Whether the source has HDR signaling. */
  sourceIsHdr: boolean;
  /** Source video width. */
  sourceWidth: number;
  /** Source video height. */
  sourceHeight: number;
  /** Source display rotation in degrees (ffmpeg autorotate may swap output dimensions). */
  sourceRotation?: number | undefined;
  /**
   * Expected number of attachment streams in the output (source attachments plus
   * cover art muxed as attachments). Checked only when provided.
   */
  sourceAttachmentCount?: number | undefined;
  /** Source audio streams (in order); codec/language are compared when provided (audio is copied). */
  sourceAudio?: { codec: string; language?: string | undefined }[] | undefined;
  /** Source file size in bytes; output >= source yields a warning. */
  sourceSizeBytes?: number | undefined;
  /** Timeout for the full decode pass in ms. Default: max(10 min, 4x source duration). */
  decodeTimeoutMs?: number | undefined;
  /** Abort the verification (kills the decode process). */
  signal?: AbortSignal | undefined;
}

export interface VerifyResult {
  ok: boolean;
  failedCheck?: string;
  /** Non-fatal findings (e.g. "output-not-smaller-than-source"). */
  warnings?: string[];
}

/** Lines of ffmpeg decode stderr that indicate a real problem (vs. harmless notices). */
const DECODE_ERROR_RE = /error|corrupt|invalid|fail|damaged|truncated|missing|illegal|overread/i;

/** True when a decode stderr blob contains at least one real error line. */
export function hasDecodeErrors(stderr: string): boolean {
  return stderr
    .split(/\r?\n/)
    .map((l) => l.trim())
    .some((l) => l.length > 0 && DECODE_ERROR_RE.test(l));
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Verify a .part output file before promotion to final path.
 *
 * Checks (in order):
 *  1. File exists and size > 0
 *  2. ffprobe succeeds on the output
 *  3. Video stream present
 *  4. Resolution unchanged (width & height match)
 *  5. Audio stream count matches sourceAudioCount
 *  6. Subtitle stream count matches sourceSubtitleCount
 *  7. Chapter count matches sourceChapterCount
 *  8. Duration within tolerance: |outDuration - srcDuration| <= max(1.5, srcDuration * 0.005)
 *  9. HDR signaling not lost when sourceIsHdr
 * 10. Decode test: ffmpeg -v error -nostdin -i <file> -f null - exits 0 with no real error lines
 *
 * Optional checks (when the corresponding VerifyOptions fields are set): rotation-aware
 * resolution, per-stream audio codec/language, attachment count; output >= source size is
 * reported as a warning (`warnings: ["output-not-smaller-than-source"]`), not a failure.
 */
export async function verifyOutput(
  partFilePath: string,
  runner: ProcessRunner,
  opts: VerifyOptions,
  ffprobeBinary = "ffprobe",
  ffmpegBinary = "ffmpeg",
): Promise<VerifyResult> {
  // --- Check 1: file exists and size > 0 ---
  try {
    const fileStat = await stat(partFilePath);
    if (fileStat.size === 0) {
      return { ok: false, failedCheck: "file-size-zero" };
    }
  } catch {
    return { ok: false, failedCheck: "file-not-found" };
  }

  // --- Check 2: ffprobe succeeds ---
  let outInfo;
  try {
    outInfo = await probeFile(partFilePath, runner, { ffprobeBinary });
  } catch {
    return { ok: false, failedCheck: "ffprobe-failed" };
  }

  // --- Check 3: video stream present ---
  if (outInfo.video.codec === "unknown") {
    return { ok: false, failedCheck: "no-video-stream" };
  }

  // --- Check 4: resolution unchanged (rotation-aware: autorotate swaps w/h for 90/270) ---
  const sameDims =
    outInfo.video.width === opts.sourceWidth && outInfo.video.height === opts.sourceHeight;
  const rot = Math.abs(opts.sourceRotation ?? 0) % 180;
  const swappedDims =
    rot === 90 &&
    outInfo.video.width === opts.sourceHeight &&
    outInfo.video.height === opts.sourceWidth;
  if (!sameDims && !swappedDims) {
    return { ok: false, failedCheck: "resolution-mismatch" };
  }

  // --- Check 5: audio stream count ---
  if (outInfo.audio.length !== opts.sourceAudioCount) {
    return { ok: false, failedCheck: "audio-count-mismatch" };
  }

  // --- Check 5b: per-stream audio codec/language (audio is always copied) ---
  if (opts.sourceAudio) {
    for (let i = 0; i < opts.sourceAudio.length; i++) {
      const src = opts.sourceAudio[i];
      const out = outInfo.audio[i];
      if (!src || !out) continue;
      if (src.codec !== "unknown" && out.codec !== src.codec) {
        return { ok: false, failedCheck: "audio-codec-mismatch" };
      }
      if (
        src.language &&
        out.language &&
        src.language.toLowerCase() !== out.language.toLowerCase()
      ) {
        return { ok: false, failedCheck: "audio-language-mismatch" };
      }
    }
  }

  // --- Check 6: subtitle stream count ---
  if (outInfo.subtitles.length !== opts.sourceSubtitleCount) {
    return { ok: false, failedCheck: "subtitle-count-mismatch" };
  }

  // --- Check 6b: attachment count (fonts, cover art) ---
  if (
    opts.sourceAttachmentCount !== undefined &&
    outInfo.attachmentCount !== opts.sourceAttachmentCount
  ) {
    return { ok: false, failedCheck: "attachment-count-mismatch" };
  }

  // --- Check 7: chapter count ---
  if (outInfo.chapterCount !== opts.sourceChapterCount) {
    return { ok: false, failedCheck: "chapter-count-mismatch" };
  }

  // --- Check 7b: chapter timestamps within 100 ms tolerance ---
  if (opts.sourceChapters && opts.sourceChapters.length > 0) {
    const CHAPTER_TOLERANCE_SECS = 0.1;
    for (let i = 0; i < opts.sourceChapters.length; i++) {
      const srcChap = opts.sourceChapters[i];
      const outChap = outInfo.chapters[i];
      if (!srcChap || !outChap) {
        return { ok: false, failedCheck: "chapter-timestamp-mismatch" };
      }
      if (
        Math.abs(outChap.startTimeSecs - srcChap.startTimeSecs) > CHAPTER_TOLERANCE_SECS ||
        Math.abs(outChap.endTimeSecs - srcChap.endTimeSecs) > CHAPTER_TOLERANCE_SECS
      ) {
        return { ok: false, failedCheck: "chapter-timestamp-mismatch" };
      }
    }
  }

  // --- Check 8: duration within tolerance ---
  const srcDur = opts.sourceDurationSecs;
  const outDur = outInfo.durationSecs;
  const tolerance = Math.max(1.5, srcDur * 0.005);
  // Unknown/zero source duration (probe could not determine it): nothing to compare against.
  if (srcDur > 0 && Math.abs(outDur - srcDur) > tolerance) {
    return { ok: false, failedCheck: "duration-mismatch" };
  }

  // --- Check 9: HDR not lost ---
  if (opts.sourceIsHdr && !outInfo.video.isHdr) {
    return { ok: false, failedCheck: "hdr-lost" };
  }

  // --- Check 10: decode test ---
  const decodeTimeout =
    opts.decodeTimeoutMs ?? Math.max(10 * 60_000, Math.round(srcDur * 4 * 1000));
  let decodeResult: { stdout: string; stderr: string; exitCode: number };
  try {
    decodeResult = await runner.run(
      ffmpegBinary,
      [
        "-v",
        "error",
        "-nostdin",
        ...ffInputGuardArgs(),
        "-i",
        toAbsoluteInput(partFilePath),
        "-f",
        "null",
        "-",
      ],
      { timeoutMs: decodeTimeout, ...(opts.signal ? { signal: opts.signal } : {}) },
    );
  } catch {
    return { ok: false, failedCheck: "decode-test-failed" };
  }

  if (decodeResult.exitCode !== 0 || hasDecodeErrors(decodeResult.stderr)) {
    return { ok: false, failedCheck: "decode-test-failed" };
  }

  // --- Warning-level: output not smaller than the source ---
  const warnings: string[] = [];
  if (opts.sourceSizeBytes && opts.sourceSizeBytes > 0) {
    try {
      const outSize = (await stat(partFilePath)).size;
      if (outSize >= opts.sourceSizeBytes) {
        warnings.push("output-not-smaller-than-source");
      }
    } catch {
      // ignore — file existence was already verified above
    }
  }

  return warnings.length > 0 ? { ok: true, warnings } : { ok: true };
}
