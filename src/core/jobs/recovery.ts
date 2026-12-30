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
 */

import { stat, unlink, readdir } from "node:fs/promises";
import { readdirSync, readlinkSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import type { Job, JournalStore } from "./journalStore.js";
import { getForeignLockedRootChecker, getLockHolderPid } from "./instanceLock.js";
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

  for (const job of jobs) {
    const partPath = `${job.outputPath}.part`;
    knownParts.add(partPath);

    switch (job.state) {
      case "encoding":
      case "verifying": {
        if (job.ffmpegPid !== undefined) {
          const identity = verifyFfmpegIdentity(job.ffmpegPid, partPath, job.ffmpegPidStart);
          if (identity === "match") {
            const outcome = await terminatePid(job.ffmpegPid);
            if (outcome === "survived") {
              // Still writing the .part: leave the job and file alone.
              report.pidsStillRunning.push(job.ffmpegPid);
              protectedParts.add(partPath);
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
            requeue(job);
            continue;
          }
        }
        await removePart(partPath);
        requeue(job);
        break;
      }

      case "interrupted":
        await removePart(partPath);
        requeue(job);
        break;

      case "failed":
        await removePart(partPath);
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
        break;
      }

      default:
        // pending / skipped: a leftover .part is not backed by a running job.
        await removePart(partPath);
        break;
    }
  }

  const orphans = await findOrphanedParts(rootPath, {
    knownParts,
    protectedParts: new Set([...protectedParts, ...report.stalePartFilesRemoved]),
    minAgeMs: options.orphanMinAgeMs ?? DEFAULT_ORPHAN_MIN_AGE_MS,
  });
  for (const part of orphans) {
    if (await tryUnlink(part)) report.stalePartFilesRemoved.push(part);
  }

  return report;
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
