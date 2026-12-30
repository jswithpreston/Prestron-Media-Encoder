/**
 * Shared batch pipeline used by BOTH `prestron encode|resume` and the TUI.
 *
 * Responsibilities:
 *   - openBatchSession: instance lock -> recovery -> batch row (in that order),
 *     lock released via explicit release(), try/finally in callers, and a
 *     synchronous process "exit" hook.
 *   - runBatch: per-file lookup / skip / encode / verify / promote with
 *     per-file isolation (a throw fails that file, never the batch),
 *     deterministic `interrupted` on abort, and batch status computed from the
 *     final job states.
 */

import { stat, unlink } from "node:fs/promises";
import { basename } from "node:path";
import type { JournalStore, Batch, BatchStatus, Job } from "../core/jobs/journalStore.js";
import { StateTransitionError } from "../core/jobs/journalStore.js";
import { recoverFolder, type RecoveryReport } from "../core/jobs/recovery.js";
import { acquireInstanceLock, type InstanceLock } from "../core/jobs/instanceLock.js";
import { buildPlan, disambiguateOutputs, type EncodePlan } from "../core/policy/planBuilder.js";
import { classify } from "../core/classifier/index.js";
import { buildArgs } from "../core/ffmpeg/argBuilder.js";
import { runEncode } from "../core/ffmpeg/runner.js";
import { verifyOutput, buildVerifyOptions } from "../core/verify/index.js";
import { prepareOutput } from "../core/ffmpeg/prepareOutput.js";
import { checkDiskSpace } from "../core/ffmpeg/diskSpace.js";
import type { MediaInfo } from "../core/probe/index.js";
import type { ParsedEpisode } from "../core/scanner/episodeParser.js";
import type { ProcessRunner, FfmpegCapabilities } from "../core/ffmpeg/capabilities.js";
import type { EncodeProgress } from "../core/ffmpeg/progressParser.js";
import { registerCleanup, unregisterCleanup } from "../platform/signals.js";
import { promoteFile } from "../core/ffmpeg/promote.js";
import {
  runSegmentedEncode,
  type CheckpointHook,
  type SegmentProgress,
} from "../core/segments/encoder.js";
import { removeJobSegments } from "../core/segments/cleanup.js";
import { DEFAULT_SEGMENT_SECS, segmentDirFor, shouldSegment } from "../core/segments/plan.js";
import { applyKindToOptions, kindOptionEffect, resolveAudioRecipe } from "./kinds.js";
import { serializeOptions, type NormalizedOptions } from "./batchOptions.js";
import { ExitError, EXIT_USAGE } from "./errors.js";

// ---------------------------------------------------------------------------
// Planning
// ---------------------------------------------------------------------------

export interface ScannedLike {
  path: string;
  parentDir: string;
  episode: ParsedEpisode | null;
}

/** Build the plan for one file from normalised options (shared by CLI + TUI). */
export function buildFilePlan(
  scanned: ScannedLike,
  mediaInfo: MediaInfo,
  caps: FfmpegCapabilities,
  opts: NormalizedOptions,
  dryRun = false,
): EncodePlan {
  const classification = classify({
    filePath: scanned.path,
    parentDirName: basename(scanned.parentDir),
    parsedEpisode: scanned.episode,
    mediaInfo,
  });
  const eff = applyKindToOptions(opts);
  const audioOverride = resolveAudioRecipe(eff);
  const ko = kindOptionEffect(opts);
  return buildPlan(mediaInfo, classification, caps, {
    ...(ko.subtitleLanguages ? { subtitleLanguages: ko.subtitleLanguages } : {}),
    ...(ko.audioLanguageOrder ? { audioLanguageOrder: ko.audioLanguageOrder } : {}),
    ...(ko.dropCommentary ? { dropCommentary: true } : {}),
    ...(ko.tenBit !== undefined ? { tenBit: ko.tenBit } : {}),
    ...(ko.coverArt ? { coverArt: ko.coverArt } : {}),
    ...(eff.profile !== "auto" ? { profileOverride: eff.profile } : {}),
    ...(eff.crf !== null ? { crfOverride: eff.crf } : {}),
    ...(eff.preset !== null ? { presetOverride: eff.preset } : {}),
    ...(eff.force ? { force: true } : {}),
    ...(eff.namingTemplate !== null ? { namingTemplate: eff.namingTemplate } : {}),
    ...(eff.kind !== null ? { kind: eff.kind } : {}),
    ...(audioOverride !== undefined ? { audioOverride } : {}),
    brandingEnabled: eff.branding,
    dryRun,
    episode: scanned.episode,
  });
}

export { buildVerifyOptions };

/** Make output names unique across a batch (core helper), keeping RunFile pairing. */
export function disambiguateRunFiles<T extends { plan: EncodePlan }>(files: T[]): T[] {
  const plans = disambiguateOutputs(files.map((f) => f.plan));
  return files.map((f, i) => ({ ...f, plan: plans[i] ?? f.plan }));
}

export interface RunFile {
  plan: EncodePlan;
  mediaInfo: MediaInfo;
  sourceSizeBytes: number;
  sourceMtimeMs: number;
}

// ---------------------------------------------------------------------------
// Session: lock -> recovery -> batch
// ---------------------------------------------------------------------------

export interface BatchSession {
  lock: InstanceLock;
  batch: Batch;
  recovery: RecoveryReport;
  /** Idempotent. Releases the lock and removes exit/cleanup hooks. */
  release: () => void;
}

export interface OpenSessionOptions {
  store: JournalStore;
  rootDir: string;
  options: NormalizedOptions;
}

/**
 * Acquire the per-folder lock BEFORE running recovery, then find or create
 * the active batch. Throws ExitError(2) if another instance holds the lock.
 */
export async function openBatchSession(o: OpenSessionOptions): Promise<BatchSession> {
  const lock = acquireInstanceLock(o.rootDir);
  if (!lock.held) {
    throw new ExitError(
      EXIT_USAGE,
      `Error: another Prestron instance is already encoding this folder (${o.rootDir}). Lock file: ${lock.lockPath}`,
    );
  }

  let released = false;
  const syncRelease = () => {
    lock.release();
  };
  const cleanup = () => {
    syncRelease();
  };
  process.on("exit", syncRelease);
  registerCleanup(cleanup);

  const release = () => {
    if (released) return;
    released = true;
    process.removeListener("exit", syncRelease);
    unregisterCleanup(cleanup);
    syncRelease();
  };

  try {
    const recovery = await recoverFolder(o.store, o.rootDir, { keepVerifiableParts: true });
    const batch =
      o.store.getActiveBatch(o.rootDir) ??
      o.store.createBatch({
        rootPath: o.rootDir,
        createdAt: Date.now(),
        status: "active",
        optionsJson: serializeOptions(o.options),
      });
    return { lock, batch, recovery, release };
  } catch (err) {
    release();
    throw err;
  }
}

/**
 * Write resolved options back to an existing batch so later resumes reuse
 * explicit overrides. Only active batches are updated; returns false otherwise.
 */
export function persistBatchOptions(
  store: JournalStore,
  batch: Batch,
  options: NormalizedOptions,
): boolean {
  const json = serializeOptions(options);
  if (batch.optionsJson === json) return true;
  return store.updateBatchOptions(batch.id, json);
}

/** Latest batch for a root: the active one, else the batch of its newest job. */
export function findLatestBatch(store: JournalStore, rootDir: string): Batch | undefined {
  const active = store.getActiveBatch(rootDir);
  if (active) return active;
  const jobs = store.getJobsForRoot(rootDir);
  const last = jobs[jobs.length - 1];
  return last ? store.getBatch(last.batchId) : undefined;
}

// ---------------------------------------------------------------------------
// Disk check
// ---------------------------------------------------------------------------

/**
 * Whether this file is encoded in segments. Every plan feature is supported by the
 * segmented final mux (it maps plan.audioStreams and their dispositions like buildArgs),
 * so this is shouldSegment; kept as the single call site for future exclusions.
 */
export function segmentable(
  plan: EncodePlan,
  mediaInfo: MediaInfo,
  resumable: boolean | null | undefined,
): boolean {
  return shouldSegment(plan, mediaInfo, resumable);
}

/**
 * Check free space once per distinct output directory.
 *
 * Need per dir = sum of its sources (outputs are assumed no larger than sources), plus
 * the largest segmented source: during the final mux of a segmented encode, its segment
 * files and the joined output exist together (~2x that output). Files run one at a time
 * and segments are removed after each promote, so only one such peak counts.
 */
export async function checkDiskPerOutputDir(
  files: RunFile[],
  resumable: boolean | null | undefined = null,
): Promise<{ ok: boolean; messages: string[]; failure?: string }> {
  const perDir = new Map<string, number>();
  const segPeak = new Map<string, number>();
  for (const f of files) {
    const dir = f.plan.estimatedOutputDir;
    perDir.set(dir, (perDir.get(dir) ?? 0) + f.sourceSizeBytes);
    if (segmentable(f.plan, f.mediaInfo, resumable)) {
      segPeak.set(dir, Math.max(segPeak.get(dir) ?? 0, f.sourceSizeBytes));
    }
  }
  for (const [dir, extra] of segPeak) perDir.set(dir, (perDir.get(dir) ?? 0) + extra);
  const messages: string[] = [];
  for (const [dir, bytes] of perDir) {
    const r = await checkDiskSpace(dir, bytes);
    if (!r.available) return { ok: false, messages, failure: r.message };
    messages.push(r.message);
  }
  return { ok: true, messages };
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

export type FileStatus = "done" | "failed" | "skipped" | "interrupted";

export interface FileRunResult {
  index: number;
  sourcePath: string;
  outputPath: string;
  status: FileStatus;
  sourceSizeBytes: number;
  outputSizeBytes: number | null;
  error?: string | undefined;
  /** Non-fatal findings (plan warnings, verify warnings). */
  warnings?: string[] | undefined;
  /**
   * Informational notes that are not problems (e.g. how many verified segments a resume
   * reused). Reported as info lines, never as warnings.
   */
  notes?: string[] | undefined;
}

export interface RunEvents {
  onFileStart?: ((index: number, file: RunFile) => void) | undefined;
  onPhase?: ((index: number, phase: "encoding" | "verifying") => void) | undefined;
  onProgress?: ((index: number, p: EncodeProgress) => void) | undefined;
  onFileEnd?: ((index: number, result: FileRunResult) => void) | undefined;
  /** Segment-level progress of a resumable (segmented) encode. */
  onSegment?: ((index: number, s: SegmentProgress) => void) | undefined;
}

export interface RunBatchOptions {
  store: JournalStore;
  batch: Batch;
  files: RunFile[];
  caps: FfmpegCapabilities;
  ffmpegPath: string;
  ffprobePath: string;
  overwrite: boolean;
  controller: AbortController;
  runner: ProcessRunner;
  events?: RunEvents | undefined;
  /** From RecoveryReport.verifiablePartials: intact .part files to re-verify and promote. */
  verifiablePartials?: { jobId: string; partPath: string }[] | undefined;
  /**
   * Segment-based checkpointing: true/false forces it on/off, null/undefined = auto
   * (video longer than 20 minutes). Audio-only and copy plans are never segmented.
   */
  resumable?: boolean | null | undefined;
  /** Target segment length in seconds (default 300, env PRESTRON_SEGMENT_SECS). */
  segmentSecs?: number | undefined;
  /** Test hook called at every segment/mux/verify/promote transition. */
  checkpointHook?: CheckpointHook | undefined;
}

/** Segment length from options, then PRESTRON_SEGMENT_SECS, then the default. */
export function resolveSegmentSecs(explicit?: number): number {
  if (explicit !== undefined && explicit > 0) return explicit;
  const env = Number(process.env["PRESTRON_SEGMENT_SECS"]);
  return Number.isFinite(env) && env > 0 ? env : DEFAULT_SEGMENT_SECS;
}

export interface BatchRunSummary {
  results: FileRunResult[];
  aborted: boolean;
  /** Files never reached because the run was aborted. */
  unprocessed: number;
  batchStatus: BatchStatus;
  done: number;
  failed: number;
  skipped: number;
  interrupted: number;
  /** Source/output bytes for files actually encoded (status done) only. */
  doneSourceBytes: number;
  doneOutputBytes: number;
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function safeUnlink(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch {
    /* ignore */
  }
}

function sourceChanged(job: Job, f: RunFile): boolean {
  return job.sourceSize !== f.sourceSizeBytes || Math.abs(job.sourceMtimeMs - f.sourceMtimeMs) >= 1;
}

/** Look up the job for a source; supersede it if the source file changed. */
async function resolveJob(
  store: JournalStore,
  batch: Batch,
  f: RunFile,
): Promise<{ job: Job; supersededSource: boolean }> {
  const existing = store.findJobBySourcePath(f.plan.sourceFile);
  let superseded = false;
  if (existing) {
    if (!sourceChanged(existing, f)) return { job: existing, supersededSource: false };
    superseded = true;
    try {
      store.transitionJobState(existing.id, existing.state, "skipped", {
        error: "superseded: source file changed (size/mtime)",
        finishedAt: Date.now(),
      });
    } catch {
      /* someone else changed it; a new job is created regardless */
    }
    // Segments of the old source can never be reused.
    await removeJobSegments(
      store,
      existing.id,
      segmentDirFor(f.plan.estimatedOutputDir, existing.id),
    );
  }
  const job = store.createJob({
    batchId: batch.id,
    sourcePath: f.plan.sourceFile,
    sourceSize: f.sourceSizeBytes,
    sourceMtimeMs: f.sourceMtimeMs,
    outputPath: f.plan.outputFile,
    state: "pending",
    planJson: JSON.stringify(f.plan),
    attempts: 0,
  });
  return { job, supersededSource: superseded };
}

/** Verify + promote an intact .part from a crashed run. Returns null if it must be re-encoded. */
async function tryPromotePartial(
  o: RunBatchOptions,
  f: RunFile,
  job: Job,
  base: Omit<FileRunResult, "status" | "outputSizeBytes">,
): Promise<FileRunResult | null> {
  const { plan, mediaInfo } = f;
  try {
    const v = await verifyOutput(
      plan.partFile,
      o.runner,
      { ...buildVerifyOptions(mediaInfo, plan), signal: o.controller.signal },
      o.ffprobePath,
      o.ffmpegPath,
    );
    if (!v.ok) {
      await safeUnlink(plan.partFile);
      return null; // job is already pending; fall through to a fresh encode
    }
    o.store.transitionJobState(job.id, job.state, "encoding", { startedAt: Date.now() });
    o.store.transitionJobState(job.id, "encoding", "verifying");
    await promoteFile(plan.partFile, plan.outputFile);
    const size = (await stat(plan.outputFile)).size;
    o.store.transitionJobState(job.id, "verifying", "done", {
      outputSize: size,
      finishedAt: Date.now(),
    });
    await removeJobSegments(o.store, job.id, segmentDirFor(plan.estimatedOutputDir, job.id));
    return {
      ...base,
      status: "done",
      outputSizeBytes: size,
      notes: ["promoted verified .part from the previous run"],
      ...(v.warnings?.length ? { warnings: v.warnings } : {}),
    };
  } catch (err) {
    if (err instanceof StateTransitionError) throw err;
    await safeUnlink(plan.partFile);
    return null;
  }
}

async function processFile(
  o: RunBatchOptions,
  index: number,
  f: RunFile,
  touched: Set<string>,
): Promise<FileRunResult> {
  const { store, controller } = o;
  const { plan, mediaInfo } = f;
  const base = {
    index,
    sourcePath: plan.sourceFile,
    outputPath: plan.outputFile,
    sourceSizeBytes: f.sourceSizeBytes,
  };

  const resolved = await resolveJob(store, o.batch, f);
  let job = resolved.job;
  const supersededSource = resolved.supersededSource;
  touched.add(job.id);

  // Skip when a non-empty output already exists (unless overwrite or source changed).
  if (!o.overwrite && !supersededSource) {
    try {
      const existing = await stat(plan.outputFile);
      if (existing.size > 0) {
        if (job.state !== "done") {
          store.transitionJobState(job.id, job.state, "done", {
            outputSize: existing.size,
            finishedAt: Date.now(),
          });
        }
        await removeJobSegments(store, job.id, segmentDirFor(plan.estimatedOutputDir, job.id));
        return { ...base, status: "skipped", outputSizeBytes: existing.size };
      }
    } catch (err) {
      if (err instanceof StateTransitionError) throw err;
      /* output does not exist: proceed */
    }
  }

  // Re-verify and promote an intact .part left by a crash during verification.
  const partial = o.verifiablePartials?.find((p) => p.jobId === job.id);
  if (partial && !o.overwrite && !supersededSource) {
    const promoted = await tryPromotePartial(o, f, job, base);
    if (promoted) return promoted;
  }

  // Creates the output dir and removes any stale .part (ffmpeg runs with -n).
  await prepareOutput(plan);

  if (job.state !== "pending") {
    // resetJobToPending is a no-op for states such as "skipped": use a fresh job then.
    store.resetJobToPending(job.id);
    job = store.getJob(job.id) ?? job;
    if (job.state !== "pending") {
      await removeJobSegments(store, job.id, segmentDirFor(plan.estimatedOutputDir, job.id));
      job = store.createJob({
        batchId: o.batch.id,
        sourcePath: plan.sourceFile,
        sourceSize: f.sourceSizeBytes,
        sourceMtimeMs: f.sourceMtimeMs,
        outputPath: plan.outputFile,
        state: "pending",
        planJson: JSON.stringify(plan),
        attempts: 0,
      });
      touched.add(job.id);
    }
  }

  const jobId = job.id;
  const segDir = segmentDirFor(plan.estimatedOutputDir, jobId);
  const hook = o.checkpointHook;
  let current: "encoding" | "verifying" = "encoding";
  store.transitionJobState(jobId, "pending", "encoding", { startedAt: Date.now() });
  o.events?.onPhase?.(index, "encoding");
  const encodeStart = Date.now();
  let lastProgressWrite = 0;

  const markInterrupted = async (): Promise<FileRunResult> => {
    await safeUnlink(plan.partFile);
    try {
      store.transitionJobState(jobId, current, "interrupted", { finishedAt: Date.now() });
    } catch {
      /* already transitioned */
    }
    return { ...base, status: "interrupted", outputSizeBytes: null };
  };

  const fail = async (message: string): Promise<FileRunResult> => {
    await safeUnlink(plan.partFile);
    // A failed job restarts from a clean slate: its segments are not trusted.
    try {
      await removeJobSegments(store, jobId, segDir);
    } catch {
      /* best effort */
    }
    try {
      store.transitionJobState(jobId, current, "failed", {
        error: message,
        finishedAt: Date.now(),
      });
    } catch {
      /* already transitioned */
    }
    return { ...base, status: "failed", outputSizeBytes: null, error: message };
  };

  const onChildStart = (pid: number) => {
    try {
      store.transitionJobState(jobId, "encoding", "encoding", { ffmpegPid: pid });
    } catch {
      /* state already changed */
    }
  };
  const onProgress = (p: EncodeProgress) => {
    const now = Date.now();
    if (now - lastProgressWrite >= 1000) {
      lastProgressWrite = now;
      try {
        store.updateJobProgress?.(jobId, p.percentDone);
      } catch {
        /* progress persistence is best effort */
      }
    }
    o.events?.onProgress?.(index, p);
  };
  const extraWarnings: string[] = [];
  const notes: string[] = [];

  try {
    let encoded = false;
    if (segmentable(plan, mediaInfo, o.resumable)) {
      const seg = await runSegmentedEncode({
        store,
        jobId,
        plan,
        mediaInfo,
        sourceSizeBytes: f.sourceSizeBytes,
        sourceMtimeMs: f.sourceMtimeMs,
        ffmpegPath: o.ffmpegPath,
        ffprobePath: o.ffprobePath,
        runner: o.runner,
        signal: controller.signal,
        segmentSecs: resolveSegmentSecs(o.segmentSecs),
        onChildStart,
        onProgress,
        onSegment: (s) => o.events?.onSegment?.(index, s),
        hook,
      });
      if (seg.status === "aborted") return await markInterrupted();
      if (seg.status === "failed") return await fail(seg.error);
      if (seg.status === "ok") {
        encoded = true;
        // The segment encoder reports its "resumed: reused N of M" line as a warning;
        // it is informational, so it is surfaced as a note instead.
        for (const w of seg.warnings) (isResumeNote(w) ? notes : extraWarnings).push(w);
      } else {
        extraWarnings.push(`not resumable, encoding the whole file: ${seg.reason}`);
      }
    }

    if (!encoded) {
      const encodeResult = await runEncode(buildArgs(plan, o.caps), {
        ffmpegBinary: o.ffmpegPath,
        sourceDurationSecs: mediaInfo.durationSecs,
        signal: controller.signal,
        onChildStart,
        onProgress,
      });

      // runEncode resolves only after the child has exited, so the .part is
      // quiescent here and it is safe to unlink / transition.
      if ((encodeResult.aborted ?? controller.signal.aborted) && !encodeResult.ok) {
        return await markInterrupted();
      }
      if (!encodeResult.ok) {
        return await fail(encodeResult.error ?? "Encode failed");
      }
    }

    current = "verifying";
    store.transitionJobState(jobId, "encoding", "verifying");
    o.events?.onPhase?.(index, "verifying");

    let verifyResult = await verifyOutput(
      plan.partFile,
      o.runner,
      { ...buildVerifyOptions(mediaInfo, plan), signal: controller.signal },
      o.ffprobePath,
      o.ffmpegPath,
    );

    // Hidden fault-injection hook for tests.
    const injected = process.env["PRESTRON_INJECT_VERIFY_FAILURE"];
    if (injected) verifyResult = { ok: false, failedCheck: injected };

    if (!verifyResult.ok) {
      // An abort kills the decode test: that is an interruption, not a bad output.
      if (controller.signal.aborted) return await markInterrupted();
      return await fail(`Verify failed: ${verifyResult.failedCheck ?? "unknown"}`);
    }
    await hook?.("verify:done");

    await promoteFile(plan.partFile, plan.outputFile);
    const outputSizeBytes = (await stat(plan.outputFile)).size;
    await hook?.("promote:done");

    store.transitionJobState(jobId, "verifying", "done", {
      outputSize: outputSizeBytes,
      finishedAt: Date.now(),
    });
    // Segments are only needed until the output is promoted.
    try {
      await removeJobSegments(store, jobId, segDir);
    } catch {
      /* recovery cleans up leftovers */
    }

    // Empirical history for calibration (best effort, after the job is done).
    try {
      const nonVideoBytes = Math.min(mediaInfo.sizeBytes, Math.max(0, mediaInfo.nonVideoSizeBytes));
      const inputVideoBytes = Math.max(1, mediaInfo.sizeBytes - nonVideoBytes);
      const outputVideoBytes = Math.max(0, outputSizeBytes - nonVideoBytes);
      store.recordEncodeHistory({
        sourcePath: mediaInfo.path,
        sourceSizeBytes: mediaInfo.sizeBytes,
        outputSizeBytes,
        sourceCodec: mediaInfo.video.codec,
        targetCodec: plan.profile.codec,
        profileName: plan.profile.name,
        crf: plan.profile.crf,
        preset: plan.profile.preset,
        bpp: mediaInfo.video.bpp,
        durationSecs: mediaInfo.durationSecs,
        encodeDurationMs: Date.now() - encodeStart,
        compressionRatio: Number((outputSizeBytes / Math.max(1, mediaInfo.sizeBytes)).toFixed(3)),
        videoCompressionRatio: Number((outputVideoBytes / inputVideoBytes).toFixed(3)),
        timestamp: Date.now(),
      });
    } catch {
      /* ignore history errors */
    }

    const warnings = [...plan.warnings, ...extraWarnings, ...(verifyResult.warnings ?? [])];
    return {
      ...base,
      status: "done",
      outputSizeBytes,
      ...(warnings.length > 0 ? { warnings } : {}),
      ...(notes.length > 0 ? { notes } : {}),
    };
  } catch (err) {
    if (err instanceof StateTransitionError) throw err;
    if (controller.signal.aborted) return await markInterrupted();
    return await fail(errMsg(err));
  }
}

/** True for the segment encoder's informational "resumed: reused N of M ..." line. */
export function isResumeNote(message: string): boolean {
  return /^resumed: reused \d+ of \d+ /.test(message);
}

/** Compute the batch status from final job states. */
export function computeBatchStatus(
  store: JournalStore,
  batch: Batch,
  touched: Set<string>,
  aborted: boolean,
  unprocessed: number,
  anyFailedThisRun: boolean,
): BatchStatus {
  if (aborted || unprocessed > 0) return "active";
  const jobs: Job[] = [...store.getJobsForBatch(batch.id)];
  for (const id of touched) {
    const j = store.getJob(id);
    if (j && !jobs.some((x) => x.id === j.id)) jobs.push(j);
  }
  const unfinished = jobs.some(
    (j) =>
      j.state === "pending" ||
      j.state === "encoding" ||
      j.state === "verifying" ||
      j.state === "interrupted",
  );
  if (unfinished) return "active";
  if (anyFailedThisRun || jobs.some((j) => j.state === "failed")) return "partial";
  return "done";
}

export async function runBatch(o: RunBatchOptions): Promise<BatchRunSummary> {
  const results: FileRunResult[] = [];
  const touched = new Set<string>();

  // Cleanup (signals) aborts and then waits for this loop to wind down, so
  // .part removal and the interrupted transition happen after ffmpeg exits.
  let resolveDone: () => void = () => undefined;
  const donePromise = new Promise<void>((res) => {
    resolveDone = res;
  });
  const cleanup = async () => {
    o.controller.abort();
    await donePromise;
  };
  registerCleanup(cleanup);

  try {
    for (let i = 0; i < o.files.length; i++) {
      if (o.controller.signal.aborted) break;
      const f = o.files[i];
      if (!f) continue;
      o.events?.onFileStart?.(i, f);

      let result: FileRunResult;
      try {
        result = await processFile(o, i, f, touched);
      } catch (err) {
        if (err instanceof StateTransitionError) {
          // Someone else owns this job: skip it, never fail the batch.
          result = {
            index: i,
            sourcePath: f.plan.sourceFile,
            outputPath: f.plan.outputFile,
            status: "skipped",
            sourceSizeBytes: f.sourceSizeBytes,
            outputSizeBytes: null,
            error: err.message,
          };
        } else {
          await safeUnlink(f.plan.partFile);
          result = {
            index: i,
            sourcePath: f.plan.sourceFile,
            outputPath: f.plan.outputFile,
            status: "failed",
            sourceSizeBytes: f.sourceSizeBytes,
            outputSizeBytes: null,
            error: errMsg(err),
          };
        }
      }
      results.push(result);
      o.events?.onFileEnd?.(i, result);
    }
  } finally {
    const aborted = o.controller.signal.aborted;
    const unprocessed = o.files.length - results.length;
    try {
      const anyFailed = results.some((r) => r.status === "failed");
      const status = computeBatchStatus(o.store, o.batch, touched, aborted, unprocessed, anyFailed);
      o.store.updateBatch(o.batch.id, {
        status,
        ...(status === "active" ? {} : { finishedAt: Date.now() }),
      });
    } catch {
      /* journal errors must not mask the run outcome */
    }
    resolveDone();
    unregisterCleanup(cleanup);
  }

  const aborted = o.controller.signal.aborted;
  const unprocessed = o.files.length - results.length;
  const anyFailed = results.some((r) => r.status === "failed");
  const batchStatus = computeBatchStatus(
    o.store,
    o.batch,
    touched,
    aborted,
    unprocessed,
    anyFailed,
  );
  const count = (s: FileStatus) => results.filter((r) => r.status === s).length;
  const doneResults = results.filter((r) => r.status === "done");
  return {
    results,
    aborted,
    unprocessed,
    batchStatus,
    done: doneResults.length,
    failed: count("failed"),
    skipped: count("skipped"),
    interrupted: count("interrupted"),
    doneSourceBytes: doneResults.reduce((n, r) => n + r.sourceSizeBytes, 0),
    doneOutputBytes: doneResults.reduce((n, r) => n + (r.outputSizeBytes ?? 0), 0),
  };
}
