/**
 * `prestron clean [path] [--dry-run] [--yes] [--json] [--rebuild-journal]`
 *
 * Previews (default) or removes:
 * - orphan `.part` files under Prestron-Encoded folders, using the same safety
 *   rules as startup recovery (journal-known parts of idle jobs; unknown parts
 *   only when old, not held open, and not inside another instance's locked tree);
 * - stale journal rows whose source file no longer exists;
 * - batch records left with no jobs once those rows are gone (a batch that still
 *   has any job, e.g. one mid-encode, is never removed).
 *
 * Jobs left in encoding/verifying are never touched: `prestron resume` recovers
 * them. The folder's instance lock is held for the whole run.
 */

import { Command } from "commander";
import { resolve } from "node:path";
import { stat, unlink } from "node:fs/promises";
import { openJournalStore } from "../core/jobs/journalDb.js";
import type { BatchStatus, JournalStore, JobState } from "../core/jobs/journalStore.js";
import { acquireInstanceLock } from "../core/jobs/instanceLock.js";
import { DEFAULT_ORPHAN_MIN_AGE_MS, findOrphanedParts } from "../core/jobs/recovery.js";
import {
  rebuildJournalFromOutputs,
  type JournalRebuildResult,
} from "../core/jobs/journalRebuild.js";
import { ExitError, EXIT_FAILURES, EXIT_USAGE } from "./errors.js";
import { formatBytes } from "./format.js";

const ACTIVE: readonly JobState[] = ["encoding", "verifying"];

export interface CleanPlan {
  rootPath: string;
  orphanParts: { path: string; sizeBytes: number }[];
  staleJobs: { id: string; sourcePath: string; state: JobState }[];
  /** Batches of this folder that have no jobs left once the stale rows are removed. */
  emptyBatches: { id: string; status: BatchStatus; createdAt: number }[];
  /** Jobs left mid-encode; their .part files are kept for `prestron resume`. */
  activeJobsKept: string[];
}

export interface CleanResult extends CleanPlan {
  dryRun: boolean;
  removedParts: string[];
  removedJobs: string[];
  /** Ids of the empty batches deleted. */
  removedBatches: string[];
  errors: { path: string; error: string }[];
  rebuild: JournalRebuildResult | null;
}

export interface CleanOptions {
  /** Delete what the preview lists. Default false (preview only). */
  apply?: boolean;
  /** Also recreate done rows from existing outputs (see journalRebuild). */
  rebuildJournal?: boolean;
  orphanMinAgeMs?: number;
}

async function sourceMissing(path: string): Promise<boolean> {
  try {
    await stat(path);
    return false;
  } catch (err) {
    // Only a definite "not found" counts; permission errors etc. keep the row.
    return (err as NodeJS.ErrnoException).code === "ENOENT";
  }
}

/** Work out what `clean` would remove. Read-only. */
export async function planClean(
  store: JournalStore,
  rootPath: string,
  options: Pick<CleanOptions, "orphanMinAgeMs"> = {},
): Promise<CleanPlan> {
  const jobs = store.getJobsForRoot(rootPath);
  const knownParts = new Set<string>();
  const protectedParts = new Set<string>();
  const activeJobsKept: string[] = [];
  const staleJobs: CleanPlan["staleJobs"] = [];

  for (const job of jobs) {
    const part = `${job.outputPath}.part`;
    if (ACTIVE.includes(job.state)) {
      protectedParts.add(part);
      activeJobsKept.push(job.sourcePath);
      continue;
    }
    knownParts.add(part);
    if (await sourceMissing(job.sourcePath)) {
      staleJobs.push({ id: job.id, sourcePath: job.sourcePath, state: job.state });
    }
  }

  const parts = await findOrphanedParts(rootPath, {
    knownParts,
    protectedParts,
    minAgeMs: options.orphanMinAgeMs ?? DEFAULT_ORPHAN_MIN_AGE_MS,
  });
  // A batch is listed only when every one of its jobs is a stale row (or it has none).
  // Jobs in encoding/verifying are never stale, so their batches are never listed.
  const staleIds = new Set(staleJobs.map((j) => j.id));
  const keptByBatch = new Set(jobs.filter((j) => !staleIds.has(j.id)).map((j) => j.batchId));
  const emptyBatches: CleanPlan["emptyBatches"] = (store.getBatchesForRoot?.(rootPath) ?? [])
    .filter((b) => !keptByBatch.has(b.id))
    .map((b) => ({ id: b.id, status: b.status, createdAt: b.createdAt }));

  const orphanParts: CleanPlan["orphanParts"] = [];
  for (const path of parts) {
    try {
      orphanParts.push({ path, sizeBytes: (await stat(path)).size });
    } catch {
      /* vanished meanwhile */
    }
  }
  return { rootPath, orphanParts, staleJobs, emptyBatches, activeJobsKept };
}

/** Plan and, when `apply` is set, delete. The caller must hold the folder lock. */
export async function runClean(
  store: JournalStore,
  rootPath: string,
  options: CleanOptions = {},
): Promise<CleanResult> {
  const apply = options.apply === true;
  const plan = await planClean(store, rootPath, options);
  const result: CleanResult = {
    ...plan,
    dryRun: !apply,
    removedParts: [],
    removedJobs: [],
    removedBatches: [],
    errors: [],
    rebuild: null,
  };
  if (apply) {
    for (const { path } of plan.orphanParts) {
      try {
        await unlink(path);
        result.removedParts.push(path);
      } catch (err) {
        result.errors.push({ path, error: err instanceof Error ? err.message : String(err) });
      }
    }
    if (plan.staleJobs.length > 0 && store.deleteJob === undefined) {
      result.errors.push({ path: rootPath, error: "journal backend cannot delete rows" });
    } else {
      for (const job of plan.staleJobs) {
        if (store.deleteJob?.(job.id) === true) result.removedJobs.push(job.sourcePath);
      }
    }
    // After the stale rows: deleteBatchIfEmpty re-checks in SQL, so a batch whose
    // stale row could not be removed (or that gained a job) is kept.
    if (plan.emptyBatches.length > 0 && store.deleteBatchIfEmpty === undefined) {
      result.errors.push({ path: rootPath, error: "journal backend cannot delete batches" });
    } else {
      for (const b of plan.emptyBatches) {
        if (store.deleteBatchIfEmpty?.(b.id) === true) result.removedBatches.push(b.id);
      }
    }
  }
  if (options.rebuildJournal === true) {
    result.rebuild = await rebuildJournalFromOutputs(store, rootPath, { dryRun: !apply });
  }
  return result;
}

export function formatClean(r: CleanResult): string {
  const lines: string[] = [`Folder: ${r.rootPath}`];
  const verb = r.dryRun ? "Would remove" : "Removed";
  const partBytes = r.orphanParts.reduce((a, p) => a + p.sizeBytes, 0);
  const partCount = r.dryRun ? r.orphanParts.length : r.removedParts.length;
  lines.push(
    `${verb} ${String(partCount)} orphan .part file(s)` +
      (r.orphanParts.length > 0 ? ` (${formatBytes(partBytes)})` : ""),
  );
  for (const p of r.orphanParts) lines.push(`  ${p.path}`);
  const jobCount = r.dryRun ? r.staleJobs.length : r.removedJobs.length;
  lines.push(`${verb} ${String(jobCount)} stale journal row(s) (source no longer exists)`);
  for (const j of r.staleJobs) lines.push(`  [${j.state}] ${j.sourcePath}`);
  if (r.emptyBatches.length > 0) {
    const batchCount = r.dryRun ? r.emptyBatches.length : r.removedBatches.length;
    lines.push(`${verb} ${String(batchCount)} empty batch record(s) (no jobs left)`);
    for (const b of r.emptyBatches) {
      lines.push(`  [${b.status}] ${b.id} (created ${new Date(b.createdAt).toISOString()})`);
    }
  }
  if (r.activeJobsKept.length > 0) {
    lines.push(
      `Kept ${String(r.activeJobsKept.length)} interrupted job(s); run "prestron resume" to recover them.`,
    );
  }
  if (r.rebuild) {
    lines.push(
      `${r.dryRun ? "Would re-register" : "Re-registered"} ${String(r.rebuild.rebuilt.length)} finished output(s)` +
        ` (already tracked: ${String(r.rebuild.alreadyTracked.length)}, unmatched: ${String(r.rebuild.unmatched.length)})`,
    );
  }
  for (const e of r.errors) lines.push(`Error: ${e.path}: ${e.error}`);
  const nothing =
    r.orphanParts.length === 0 &&
    r.staleJobs.length === 0 &&
    r.emptyBatches.length === 0 &&
    (r.rebuild?.rebuilt.length ?? 0) === 0;
  if (r.dryRun && !nothing) lines.push(`Preview only. Re-run with --yes to apply.`);
  return lines.join("\n");
}

export function makeCleanCommand(): Command {
  return new Command("clean")
    .argument("[path]", "Directory to clean", ".")
    .description("Preview or remove orphan .part files, stale journal rows and empty batches")
    .option("--dry-run", "Preview only (the default)")
    .option("-y, --yes", "Delete what the preview lists")
    .option("--json", "Output JSON")
    .option("--rebuild-journal", "Re-register existing Prestron-Encoded outputs as done jobs")
    .option("--db <path>", "Custom journal DB path")
    .action(
      async (
        pathArg: string,
        opts: {
          dryRun?: boolean;
          yes?: boolean;
          json?: boolean;
          rebuildJournal?: boolean;
          db?: string;
        },
      ) => {
        const rootPath = resolve(pathArg);
        try {
          if (!(await stat(rootPath)).isDirectory()) throw new Error("not a directory");
        } catch {
          throw new ExitError(EXIT_USAGE, `Error: ${rootPath} is not a directory.`);
        }
        const lock = acquireInstanceLock(rootPath);
        if (!lock.held) {
          throw new ExitError(
            EXIT_USAGE,
            `Error: another Prestron instance is using this folder (${rootPath}). Lock file: ${lock.lockPath}`,
          );
        }
        try {
          const store = openJournalStore(opts.db);
          try {
            for (const w of store.warnings ?? []) console.error(`Warning: ${w}`);
            const result = await runClean(store, rootPath, {
              apply: opts.yes === true && opts.dryRun !== true,
              rebuildJournal: opts.rebuildJournal === true,
            });
            console.log(opts.json ? JSON.stringify(result, null, 2) : formatClean(result));
            if (result.errors.length > 0) throw new ExitError(EXIT_FAILURES, "");
          } finally {
            store.close();
          }
        } finally {
          lock.release();
        }
      },
    );
}
