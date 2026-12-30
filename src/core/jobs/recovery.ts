/**
 * Recovery module: runs on startup before encoding begins.
 *
 * Reconciles the journal with the filesystem for one root folder:
 * 1. Jobs left in 'encoding'/'verifying' (crash / kill -9): the recorded ffmpeg
 *    PID is terminated ONLY if it is verifiably our ffmpeg (see processIdentity),
 *    the stale .part is removed (or kept for re-verification, see
 *    `keepVerifiableParts`) and the job is re-queued.
 * 2. Jobs left in 'interrupted': lingering .part removed, job re-queued.
 * 3. Jobs in 'failed': re-queued while attempts < maxAttempts, else left failed.
 * 4. Jobs in 'done' whose output is missing or empty: re-queued. When the
 *    output exists and is non-empty but its size differs from the journal
 *    (e.g. tags rewritten, remuxed by the user), the recorded size is refreshed
 *    instead of re-encoding.
 * 5. Orphaned .part files belonging to this root are removed. Subtrees whose
 *    root is held by another live instance's lock are skipped. Processes that
 *    are not recorded in the journal are never signalled.
 * 6. Segment checkpoints (docs/segment-resume.md): kept for jobs that can still
 *    resume (encoding/verifying/interrupted/pending), with a stale temporary
 *    segment removed and its row reset; removed for failed, skipped (superseded)
 *    and done jobs, and segment directories of job ids unknown to the journal.
 */

import { stat, unlink, readdir } from "node:fs/promises";
import { readdirSync, readlinkSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { rm } from "node:fs/promises";
import type { Job, JournalStore } from "./journalStore.js";
import { getForeignLockedRootChecker, getLockHolderPid } from "./instanceLock.js";
import { removeJobSegments } from "../segments/cleanup.js";
import { SEGMENTS_DIR_NAME } from "../segments/plan.js";
import {
  isPidAlive,
  isSignalablePid,
  procIdentitySupported,
  verifyFfmpegIdentity,
} from "./processIdentity.js";

export interface RecoveryOptions {
  /** Re-queue a failed job only while its attempts < maxAttempts. Default 3. */
  maxAttempts?: number;
  /**
   * When true, a job in 'verifying' whose .part exists with size > 0 keeps its
   * .part file and is listed in `verifiablePartials` so the caller can re-verify
   * and promote it. The job is still reset to pending. Default false.
   */
  keepVerifiableParts?: boolean;
  /** Unjournaled .part files younger than this are left alone. Default 10 minutes. */
  orphanMinAgeMs?: number;
}

export interface RecoveryReport {
  stalePartFilesRemoved: string[];
  jobsRequeued: string[];
  missingOutputsRequeued: string[];
  /** Done jobs whose output exists but changed size: the journal size was refreshed. */
  outputSizesRefreshed: string[];
  /** PIDs that were verified as ours and are now gone. */
  orphanedFfmpegPidsTerminated: number[];
  /** Journal PIDs not signalled (reused PID, unsupported platform, invalid). */
  pidsSkipped: { pid: number; reason: string }[];
  /** PIDs that were ours but survived SIGKILL; the job was left untouched. */
  pidsStillRunning: number[];
  /** Failed jobs left failed because attempts >= maxAttempts. */
  jobsExhausted: string[];
  /** Jobs in 'verifying' with a non-empty .part kept for re-verification. */
  verifiablePartials: { jobId: string; partPath: string }[];
  /** Jobs whose verified segments were kept so the encode resumes mid-file. */
  resumableJobs: { jobId: string; sourcePath: string; verified: number; total: number }[];
  /** Segment directories removed (failed/superseded/done/unknown jobs). */
  segmentDirsRemoved: string[];
}

export type TerminateOutcome = "gone" | "terminated" | "survived";

const sleep = (ms: number): Promise<void> => new Promise((res) => setTimeout(res, ms));

/**
 * SIGTERM, wait up to 5s, SIGKILL, wait up to 2s. Reports the true outcome:
 * "survived" means the process is still alive afterwards. Refuses pid <= 1.
 */
export async function terminatePid(pid: number): Promise<TerminateOutcome> {
  if (!isSignalablePid(pid)) return "survived";
  if (!isPidAlive(pid)) return "gone";
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    /* may have vanished or be unsignalable; re-checked below */
  }
  for (let i = 0; i < 50; i++) {
    await sleep(100);
    if (!isPidAlive(pid)) return "terminated";
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    /* ignore */
  }
  for (let i = 0; i < 20; i++) {
    await sleep(100);
    if (!isPidAlive(pid)) return "terminated";
  }
  return "survived";
}

async function tryUnlink(path: string): Promise<boolean> {
  try {
    await unlink(path);
    return true;
  } catch {
    return false;
  }
}

function isInside(root: string, candidate: string): boolean {
  const r = resolve(root);
  const c = resolve(candidate);
  return c === r || c.startsWith(r.endsWith(sep) ? r : r + sep);
}

async function fileSize(path: string): Promise<number | null> {
  try {
    return (await stat(path)).size;
  } catch {
    return null;
  }
}

export async function recoverFolder(
  store: JournalStore,
  rootPath: string,
  options: RecoveryOptions = {},
): Promise<RecoveryReport> {
  const maxAttempts = options.maxAttempts ?? 3;
  const report: RecoveryReport = {
    stalePartFilesRemoved: [],
    jobsRequeued: [],
    missingOutputsRequeued: [],
    outputSizesRefreshed: [],
    orphanedFfmpegPidsTerminated: [],
    pidsSkipped: [],
    pidsStillRunning: [],
    jobsExhausted: [],
    verifiablePartials: [],
    resumableJobs: [],
    segmentDirsRemoved: [],
  };

  const jobs = store.getJobsForRoot(rootPath);
  /** .part paths of this root known from the journal, safe to delete once the job is not running. */
  const knownParts = new Set<string>();
  /** .part paths we must not touch (still-running or kept for verification). */
  const protectedParts = new Set<string>();

  const removePart = async (partPath: string): Promise<void> => {
    if (!isInside(rootPath, partPath)) return;
    if (await tryUnlink(partPath)) report.stalePartFilesRemoved.push(partPath);
  };

  const requeue = (job: Job): void => {
    store.resetJobToPending(job.id);
    report.jobsRequeued.push(job.sourcePath);
  };

  /** Segment dirs that belong to a kept (resumable) job. */
  const keptSegmentDirs = new Set<string>();

  const keepSegments = async (job: Job): Promise<void> => {
    const segs = store.getJobSegments(job.id);
    if (segs.length === 0) return;
    for (const s of segs) {
      keptSegmentDirs.add(dirname(s.partPath));
      const tmp = `${s.partPath}.part`;
      knownParts.add(tmp);
      if (s.state === "encoding" || s.state === "failed") await removePart(tmp);
    }
    store.resetActiveSegments(job.id);
    report.resumableJobs.push({
      jobId: job.id,
      sourcePath: job.sourcePath,
      verified: segs.filter((s) => s.state === "verified").length,
      total: segs.length,
    });
  };

  const dropSegments = async (job: Job): Promise<void> => {
    if (store.getJobSegments(job.id).length === 0) return;
    report.segmentDirsRemoved.push(...(await removeJobSegments(store, job.id)));
  };

  for (const job of jobs) {
    const partPath = `${job.outputPath}.part`;
    knownParts.add(partPath);

    switch (job.state) {
      case "encoding":
      case "verifying": {
        if (job.ffmpegPid !== undefined) {
          let identity = verifyFfmpegIdentity(job.ffmpegPid, partPath, job.ffmpegPidStart);
          if (identity === "mismatch") {
            // A segment encode writes inside the job's segment directory instead.
            const segDir = store.getJobSegments(job.id)[0]?.partPath;
            if (segDir !== undefined) {
              identity = verifyFfmpegIdentity(
                job.ffmpegPid,
                dirname(segDir) + sep,
                job.ffmpegPidStart,
              );
            }
          }
          if (identity === "match") {
            const outcome = await terminatePid(job.ffmpegPid);
            if (outcome === "survived") {
              // Still writing the .part: leave the job and file alone (segments too).
              report.pidsStillRunning.push(job.ffmpegPid);
              protectedParts.add(partPath);
              for (const s of store.getJobSegments(job.id)) {
                keptSegmentDirs.add(dirname(s.partPath));
                protectedParts.add(`${s.partPath}.part`);
              }
              continue;
            }
            report.orphanedFfmpegPidsTerminated.push(job.ffmpegPid);
          } else if (identity !== "gone") {
            report.pidsSkipped.push({
              pid: job.ffmpegPid,
              reason:
                identity === "unsupported"
                  ? "process identity cannot be verified on this platform"
                  : "pid does not belong to this job's ffmpeg",
            });
          }
        }

        if (options.keepVerifiableParts === true && job.state === "verifying") {
          const size = await fileSize(partPath);
          if (size !== null && size > 0) {
            report.verifiablePartials.push({ jobId: job.id, partPath });
            protectedParts.add(partPath);
            await keepSegments(job);
            requeue(job);
            continue;
          }
        }
        await removePart(partPath);
        await keepSegments(job);
        requeue(job);
        break;
      }

      case "interrupted":
        await removePart(partPath);
        await keepSegments(job);
        requeue(job);
        break;

      case "failed":
        await removePart(partPath);
        await dropSegments(job);
        if (job.attempts < maxAttempts) {
          requeue(job);
        } else {
          report.jobsExhausted.push(job.sourcePath);
        }
        break;

      case "done": {
        // A finished job has no live ffmpeg; any recorded PID is ignored.
        const size = await fileSize(job.outputPath);
        if (size === null || size === 0) {
          store.resetJobToPending(job.id);
          report.missingOutputsRequeued.push(job.sourcePath);
        } else if (job.outputSize != null && job.outputSize !== size) {
          try {
            store.transitionJobState(job.id, "done", "done", { outputSize: size });
            report.outputSizesRefreshed.push(job.sourcePath);
          } catch {
            /* state changed under us; leave it */
          }
        }
        await removePart(partPath);
        await dropSegments(job);
        break;
      }

      case "pending":
        // A leftover .part is not backed by a running job; segments may still resume.
        await removePart(partPath);
        await keepSegments(job);
        break;

      default:
        // skipped (superseded or already done elsewhere): nothing to resume.
        await removePart(partPath);
        await dropSegments(job);
        break;
    }
  }

  const minAgeMs = options.orphanMinAgeMs ?? DEFAULT_ORPHAN_MIN_AGE_MS;
  const orphans = await findOrphanedParts(rootPath, {
    knownParts,
    protectedParts: new Set([...protectedParts, ...report.stalePartFilesRemoved]),
    minAgeMs,
  });
  for (const part of orphans) {
    if (await tryUnlink(part)) report.stalePartFilesRemoved.push(part);
  }
  await cleanOrphanedSegmentDirs(store, rootPath, report, keptSegmentDirs, minAgeMs);

  return report;
}

/**
 * Remove `.prestron-segments/<id>` directories under this root whose job id is unknown to
 * the journal (any root) and that are older than minAgeMs. Directories of known jobs are
 * handled per job above, so a nested folder encoded as its own root is never touched.
 */
async function cleanOrphanedSegmentDirs(
  store: JournalStore,
  root: string,
  report: RecoveryReport,
  kept: Set<string>,
  minAgeMs: number,
): Promise<void> {
  let isForeignLocked: (dir: string) => boolean;
  try {
    if (getLockHolderPid(root) !== null) return;
    isForeignLocked = getForeignLockedRootChecker();
  } catch {
    return; // cannot tell: be conservative
  }

  const visit = async (segRoot: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(segRoot, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const dir = join(segRoot, e.name);
      if (kept.has(dir) || store.getJob(e.name) !== undefined) continue;
      try {
        if (Date.now() - (await stat(dir)).mtimeMs < minAgeMs) continue;
        await rm(dir, { recursive: true, force: true });
        report.segmentDirsRemoved.push(dir);
      } catch {
        /* best effort */
      }
    }
  };

  const walk = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const full = join(dir, e.name);
      // Another live instance owns this subtree: its checkpoints may be in use.
      if (isForeignLocked(full)) continue;
      if (e.name === SEGMENTS_DIR_NAME && basename(dir) === "Prestron-Encoded") {
        await visit(full);
      } else if (e.name !== SEGMENTS_DIR_NAME) {
        await walk(full);
      }
    }
  };
  await walk(root);
}

/** Unjournaled .part files younger than this are presumed in use. */
export const DEFAULT_ORPHAN_MIN_AGE_MS = 10 * 60 * 1000;

export interface OrphanSweepContext {
  /** .part paths known from the journal: removable regardless of age. */
  knownParts: ReadonlySet<string>;
  /** .part paths that must never be touched. */
  protectedParts: ReadonlySet<string>;
  /** Unknown .part files younger than this are skipped. */
  minAgeMs: number;
}

/** Best effort: is any process holding this file open? Linux only. */
function isHeldOpen(path: string): boolean {
  if (!procIdentitySupported()) return false;
  let pids: string[];
  try {
    pids = readdirSync("/proc").filter((n) => /^\d+$/.test(n));
  } catch {
    return false;
  }
  for (const pid of pids) {
    let fds: string[];
    try {
      fds = readdirSync(`/proc/${pid}/fd`);
    } catch {
      continue;
    }
    for (const fd of fds) {
      try {
        if (readlinkSync(`/proc/${pid}/fd/${fd}`) === path) return true;
      } catch {
        /* fd closed or unreadable */
      }
    }
  }
  return false;
}

/**
 * List leftover .part files under root's Prestron-Encoded directories that are
 * safe to delete (nothing is deleted here). Journal-known, non-protected parts
 * qualify; unknown ones only when older than minAgeMs and not held open.
 * Returns nothing when another live instance holds root's lock, and skips any
 * subdirectory that is itself the root of another live instance's lock.
 */
export async function findOrphanedParts(root: string, ctx: OrphanSweepContext): Promise<string[]> {
  const found: string[] = [];
  let isForeignLocked: (dir: string) => boolean;
  try {
    if (getLockHolderPid(root) !== null) return found;
    isForeignLocked = getForeignLockedRootChecker();
    // An ancestor folder being encoded by another instance also owns this tree.
    for (let dir = dirname(resolve(root)); dir !== dirname(dir); dir = dirname(dir)) {
      if (isForeignLocked(dir)) return found;
    }
  } catch {
    return found; // cannot tell: be conservative
  }

  const walk = async (dir: string, inEncoded: boolean): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        // Segment checkpoints are managed per job (kept for resumable jobs).
        if (entry.name === SEGMENTS_DIR_NAME) continue;
        // Another instance owns this subtree: its .part files may be live.
        if (isForeignLocked(full)) continue;
        await walk(full, inEncoded || entry.name === "Prestron-Encoded");
        continue;
      }
      if (!inEncoded || !entry.isFile() || !entry.name.endsWith(".part")) continue;
      if (ctx.protectedParts.has(full)) continue;
      if (!ctx.knownParts.has(full)) {
        try {
          const st = await stat(full);
          if (Date.now() - st.mtimeMs < ctx.minAgeMs) continue;
        } catch {
          continue;
        }
        if (isHeldOpen(full)) continue;
      }
      found.push(full);
    }
  };

  await walk(root, false);
  return found;
}
