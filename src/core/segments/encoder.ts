/**
 * Segmented (resumable) video encode: plan or reuse keyframe-aligned segments, encode the
 * ones not yet verified, then concat-mux them with the source's other streams into
 * plan.partFile. The caller then runs the usual verify + promote. See
 * docs/segment-resume.md.
 */

import { mkdir, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { EncodePlan } from "../policy/planBuilder.js";
import type { MediaInfo } from "../probe/index.js";
import type { ProcessRunner } from "../ffmpeg/capabilities.js";
import type { EncodeProgress } from "../ffmpeg/progressParser.js";
import type { JobSegment, JournalStore } from "../jobs/journalStore.js";
import { runEncode } from "../ffmpeg/runner.js";
import { promoteFile } from "../ffmpeg/promote.js";
import { buildConcatList, buildMuxArgs, buildSegmentArgs } from "./args.js";
import { removeJobSegments } from "./cleanup.js";
import {
  planSegments,
  seg0DurationUs,
  secsToUs,
  segmentDirFor,
  segmentFileName,
  segmentFingerprint,
  targetTimes,
  type SegmentRange,
} from "./plan.js";
import {
  probeKeyframeCandidates,
  probeSegmentOrigin,
  probeStartUs,
  verifySegment,
  type SegmentOrigin,
  type SegmentSpanExpectation,
} from "./probe.js";

/** Named points where tests inject aborts/crashes ("segment:2:start", "mux:done", ...). */
export type CheckpointHook = (point: string) => void | Promise<void>;

export interface SegmentProgress {
  jobId: string;
  total: number;
  verified: number;
  /** Segment being encoded, or null during planning/mux. */
  current: number | null;
  phase: "planning" | "encoding" | "muxing";
}

export interface SegmentedEncodeContext {
  store: JournalStore;
  jobId: string;
  plan: EncodePlan;
  mediaInfo: MediaInfo;
  sourceSizeBytes: number;
  sourceMtimeMs: number;
  ffmpegPath: string;
  ffprobePath: string;
  runner: ProcessRunner;
  signal: AbortSignal;
  segmentSecs: number;
  onChildStart?: ((pid: number) => void) | undefined;
  /** Progress across the whole file (percentDone/outTimeSecs include finished segments). */
  onProgress?: ((p: EncodeProgress) => void) | undefined;
  onSegment?: ((s: SegmentProgress) => void) | undefined;
  hook?: CheckpointHook | undefined;
}

export type SegmentedOutcome =
  | { status: "ok"; segments: number; reused: number; warnings: string[] }
  | { status: "aborted" }
  | { status: "failed"; error: string }
  /**
   * Not segmentable (no usable keyframes, too short, or this ffmpeg/source does not cut
   * segments frame-exactly): caller falls back to whole-file. Any segments are removed.
   */
  | { status: "unsupported"; reason: string };

const US = 1_000_000;

async function safeUnlink(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch {
    /* ignore */
  }
}

async function fileSize(path: string): Promise<number | null> {
  try {
    return (await stat(path)).size;
  } catch {
    return null;
  }
}

function rangeOf(s: JobSegment, lastIdx: number): SegmentRange {
  return {
    idx: s.idx,
    startUs: secsToUs(s.startSecs),
    endUs: secsToUs(s.endSecs),
    last: s.idx === lastIdx,
  };
}

/** Load a matching segment plan, or create one (probing keyframes). */
async function loadOrPlan(
  ctx: SegmentedEncodeContext,
  dir: string,
  fingerprint: string,
): Promise<JobSegment[] | { unsupported: string }> {
  const existing = ctx.store.getJobSegments(ctx.jobId);
  if (existing.length > 0 && existing.every((s) => s.fingerprint === fingerprint)) {
    return existing;
  }
  if (existing.length > 0) await removeJobSegments(ctx.store, ctx.jobId, dir);

  const durationUs = secsToUs(ctx.mediaInfo.durationSecs);
  const targetUs = Math.round(ctx.segmentSecs * US);
  const targets = targetTimes(durationUs, targetUs);
  if (targets.length === 0) return { unsupported: "file is shorter than two segments" };
  let candidates: number[];
  try {
    candidates = await probeKeyframeCandidates(
      ctx.runner,
      ctx.ffprobePath,
      ctx.plan.sourceFile,
      ctx.mediaInfo.videoStreamIndex,
      targets,
      ctx.signal,
    );
  } catch (err) {
    return { unsupported: `keyframe scan failed (${err instanceof Error ? err.message : ""})` };
  }
  const ranges = planSegments(candidates, durationUs, targetUs);
  if (ranges.length < 2) return { unsupported: "no usable keyframe boundaries found" };
  return ctx.store.createJobSegments(
    ctx.jobId,
    ranges.map((r) => ({
      idx: r.idx,
      startSecs: r.startUs / US,
      endSecs: r.endUs / US,
      partPath: join(dir, segmentFileName(r.idx)),
      fingerprint,
    })),
  );
}

export async function runSegmentedEncode(ctx: SegmentedEncodeContext): Promise<SegmentedOutcome> {
  const { store, jobId, plan, signal } = ctx;
  // A function (not a property read) so the checks after awaited hooks are not narrowed away.
  const aborted = (): boolean => signal.aborted;
  const dir = segmentDirFor(plan.estimatedOutputDir, jobId);
  const fingerprint = segmentFingerprint(
    plan,
    {
      sizeBytes: ctx.sourceSizeBytes,
      mtimeMs: ctx.sourceMtimeMs,
      videoStreamIndex: ctx.mediaInfo.videoStreamIndex,
    },
    ctx.segmentSecs,
  );

  ctx.onSegment?.({ jobId, total: 0, verified: 0, current: null, phase: "planning" });
  const loaded = await loadOrPlan(ctx, dir, fingerprint);
  if (!Array.isArray(loaded)) return { status: "unsupported", reason: loaded.unsupported };
  if (aborted()) return { status: "aborted" };

  // Drop the plan and its files, then let the caller encode the whole file instead.
  const giveUp = async (reason: string): Promise<SegmentedOutcome> => {
    await removeJobSegments(store, jobId, dir);
    return { status: "unsupported", reason };
  };

  let origin: SegmentOrigin;
  try {
    origin = await probeSegmentOrigin(
      ctx.runner,
      ctx.ffprobePath,
      ctx.ffmpegPath,
      plan,
      ctx.mediaInfo.videoStreamIndex,
      signal,
    );
  } catch (err) {
    if (aborted()) return { status: "aborted" };
    return giveUp(`video start time probe failed (${err instanceof Error ? err.message : ""})`);
  }
  if (aborted()) return { status: "aborted" };

  store.resetActiveSegments(jobId);
  await mkdir(dir, { recursive: true });

  const segments = store.getJobSegments(jobId);
  const lastIdx = segments.length - 1;
  const totalSecs = Math.max(ctx.mediaInfo.durationSecs, segments[lastIdx]?.endSecs ?? 0);
  let doneSecs = 0;
  let verified = 0;
  let reused = 0;

  for (const seg of segments) {
    const range = rangeOf(seg, lastIdx);
    const segSecs = (range.endUs - range.startUs) / US;

    if (seg.state === "verified") {
      const size = await fileSize(seg.partPath);
      if (size !== null && size > 0 && size === seg.sizeBytes) {
        doneSecs += segSecs;
        verified++;
        reused++;
        continue;
      }
      // Missing or changed on disk: encode it again.
      store.transitionSegmentState(jobId, seg.idx, "verified", "pending");
    }

    if (aborted()) return { status: "aborted" };
    await ctx.hook?.(`segment:${String(seg.idx)}:start`);
    if (aborted()) return { status: "aborted" };

    ctx.onSegment?.({
      jobId,
      total: segments.length,
      verified,
      current: seg.idx,
      phase: "encoding",
    });
    const tmp = `${seg.partPath}.part`;
    await safeUnlink(tmp);
    await safeUnlink(seg.partPath);
    store.transitionSegmentState(jobId, seg.idx, "pending", "encoding");

    // Segment 0 runs without -ss: its cut is measured from where its first frame lands.
    // Every segment is then checked frame-exactly against its boundaries.
    const isFirst = seg.idx === 0;
    const durationUs =
      isFirst && !range.last
        ? seg0DurationUs(range.endUs, origin.videoStartUs, origin.firstOutUs)
        : undefined;
    const span: SegmentSpanExpectation = {
      firstUs: isFirst ? origin.firstOutUs : 0,
      ...(range.last
        ? {}
        : { maxLenUs: range.endUs - (isFirst ? origin.videoStartUs : range.startUs) }),
    };

    const base = doneSecs;
    const result = await runEncode(buildSegmentArgs(plan, range, tmp, durationUs), {
      ffmpegBinary: ctx.ffmpegPath,
      sourceDurationSecs: segSecs,
      signal,
      onChildStart: ctx.onChildStart,
      onProgress: (p) => {
        const out = base + Math.min(p.outTimeSecs, segSecs);
        ctx.onProgress?.({
          ...p,
          outTimeSecs: out,
          percentDone: totalSecs > 0 ? Math.min(100, (out / totalSecs) * 100) : 0,
        });
      },
    });

    if ((result.aborted ?? signal.aborted) && !result.ok) {
      store.transitionSegmentState(jobId, seg.idx, "encoding", "pending");
      return { status: "aborted" };
    }
    if (!result.ok) {
      store.transitionSegmentState(jobId, seg.idx, "encoding", "failed");
      return {
        status: "failed",
        error: `Segment ${String(seg.idx)} encode failed: ${result.error ?? "unknown error"}`,
      };
    }
    await ctx.hook?.(`segment:${String(seg.idx)}:encoded`);

    const check = await verifySegment(ctx.runner, ctx.ffprobePath, tmp, segSecs, span);
    if (!check.ok && check.timing) {
      await safeUnlink(tmp);
      return giveUp(
        `segment ${String(seg.idx)} was not cut frame-exactly by this ffmpeg (${check.reason ?? "timing"})`,
      );
    }
    if (!check.ok) {
      await safeUnlink(tmp);
      store.transitionSegmentState(jobId, seg.idx, "encoding", "failed");
      return {
        status: "failed",
        error: `Segment ${String(seg.idx)} check failed: ${check.reason ?? "unknown"}`,
      };
    }
    await promoteFile(tmp, seg.partPath);
    const size = (await fileSize(seg.partPath)) ?? 0;
    store.transitionSegmentState(jobId, seg.idx, "encoding", "verified", { sizeBytes: size });
    doneSecs += segSecs;
    verified++;
    await ctx.hook?.(`segment:${String(seg.idx)}:verified`);
  }

  // --- Final mux ---------------------------------------------------------------
  if (aborted()) return { status: "aborted" };
  await ctx.hook?.("mux:start");
  if (aborted()) return { status: "aborted" };
  ctx.onSegment?.({ jobId, total: segments.length, verified, current: null, phase: "muxing" });

  const first = segments[0];
  let v0 = 0;
  if (first) {
    try {
      v0 = await probeStartUs(ctx.runner, ctx.ffprobePath, first.partPath);
    } catch {
      v0 = 0;
    }
  }
  const listPath = join(dir, "list.ffconcat");
  await writeFile(
    listPath,
    buildConcatList(
      segments.map((s) => ({ ...rangeOf(s, lastIdx), fileName: segmentFileName(s.idx) })),
      origin.videoStartUs,
    ),
  );
  await safeUnlink(plan.partFile);
  const mux = await runEncode(buildMuxArgs(plan, listPath, v0), {
    ffmpegBinary: ctx.ffmpegPath,
    sourceDurationSecs: totalSecs,
    signal,
    onChildStart: ctx.onChildStart,
  });
  if ((mux.aborted ?? signal.aborted) && !mux.ok) return { status: "aborted" };
  if (!mux.ok) return { status: "failed", error: `Mux failed: ${mux.error ?? "unknown error"}` };
  await ctx.hook?.("mux:done");

  return {
    status: "ok",
    segments: segments.length,
    reused,
    warnings:
      reused > 0
        ? [`resumed: reused ${String(reused)} of ${String(segments.length)} verified segment(s)`]
        : [],
  };
}
