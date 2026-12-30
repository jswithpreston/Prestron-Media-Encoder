/**
 * `prestron status [path] [--json]` — read-only view of the journal for a folder.
 */

import { Command } from "commander";
import { resolve, basename } from "node:path";
import { openJournalStore } from "../core/jobs/journalDb.js";
import type { JournalStore, JobState } from "../core/jobs/journalStore.js";
import { findLatestBatch } from "./batchRunner.js";
import { latestJobsBySource } from "./resume.js";

export interface StatusInfo {
  rootPath: string;
  batch: { id: string; status: string; createdAt: number; finishedAt: number | null } | null;
  counts: Record<JobState, number>;
  current: { sourcePath: string; attempts: number; startedAt: number | null } | null;
  lastError: { sourcePath: string; error: string; attempts: number } | null;
  total: number;
}

const ALL_STATES: JobState[] = [
  "pending",
  "encoding",
  "verifying",
  "done",
  "failed",
  "skipped",
  "interrupted",
];

export function buildStatus(store: JournalStore, rootPath: string): StatusInfo {
  const batch = findLatestBatch(store, rootPath);
  const jobs = latestJobsBySource(store.getJobsForRoot(rootPath));
  const counts = Object.fromEntries(ALL_STATES.map((s) => [s, 0])) as Record<JobState, number>;
  for (const j of jobs) counts[j.state]++;
  const running = jobs.find((j) => j.state === "encoding" || j.state === "verifying");
  const failedJobs = jobs.filter((j) => j.error && j.state === "failed");
  const lastFailed = failedJobs[failedJobs.length - 1];
  return {
    rootPath,
    batch: batch
      ? {
          id: batch.id,
          status: batch.status,
          createdAt: batch.createdAt,
          finishedAt: batch.finishedAt ?? null,
        }
      : null,
    counts,
    current: running
      ? {
          sourcePath: running.sourcePath,
          attempts: running.attempts,
          startedAt: running.startedAt ?? null,
        }
      : null,
    lastError:
      lastFailed?.error !== undefined
        ? {
            sourcePath: lastFailed.sourcePath,
            error: lastFailed.error,
            attempts: lastFailed.attempts,
          }
        : null,
    total: jobs.length,
  };
}

export function formatStatus(s: StatusInfo): string {
  if (!s.batch && s.total === 0) {
    return `No batch found for ${s.rootPath}. Run "prestron encode --yes" to start one.`;
  }
  const lines: string[] = [];
  lines.push(`Folder: ${s.rootPath}`);
  if (s.batch) lines.push(`Batch:  ${s.batch.id} (${s.batch.status})`);
  lines.push(
    "Jobs:   " +
      ALL_STATES.map((st) => `${st}=${String(s.counts[st])}`).join("  ") +
      `  total=${String(s.total)}`,
  );
  if (s.current) {
    lines.push(
      `Current: ${basename(s.current.sourcePath)} (attempt ${String(s.current.attempts + 1)})`,
    );
  }
  if (s.lastError) {
    lines.push(
      `Last error: ${basename(s.lastError.sourcePath)} (attempts ${String(s.lastError.attempts)}): ${s.lastError.error.split("\n").filter(Boolean).pop() ?? ""}`,
    );
  }
  if (s.batch?.status === "active") lines.push(`Resume with: prestron resume ${s.rootPath}`);
  return lines.join("\n");
}

export function makeStatusCommand(): Command {
  return new Command("status")
    .argument("[path]", "Directory to inspect", ".")
    .description("Show the journal status for a folder (read-only)")
    .option("--json", "Output JSON")
    .option("--db <path>", "Custom journal DB path")
    .action((pathArg: string, opts: { json?: boolean; db?: string }) => {
      const rootPath = resolve(pathArg);
      const store = openJournalStore(opts.db);
      try {
        const s = buildStatus(store, rootPath);
        console.log(opts.json ? JSON.stringify(s, null, 2) : formatStatus(s));
      } finally {
        store.close();
      }
    });
}
