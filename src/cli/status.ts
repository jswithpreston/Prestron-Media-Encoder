/**
 * `prestron status [path] [--json]` — read-only view of the journal for a folder.
 */

import { Command } from "commander";
import { resolve, basename } from "node:path";
import { openJournalStore } from "../core/jobs/journalDb.js";
import type { Job, JobSegment, JournalStore, JobState } from "../core/jobs/journalStore.js";
import { findLatestBatch } from "./batchRunner.js";
import { latestJobsBySource } from "./resume.js";

export interface StatusInfo {
  rootPath: string;
  batch: { id: string; status: string; createdAt: number; finishedAt: number | null } | null;
  counts: Record<JobState, number>;
  current: { sourcePath: string; attempts: number; startedAt: number | null } | null;
  lastError: { sourcePath: string; error: string; attempts: number } | null;
  total: number;
  /** Segment checkpoints of the running (or last resumable) job, when it is segmented. */
  segments: SegmentStatus | null;
}

export interface SegmentStatus {
  sourcePath: string;
  jobState: JobState;
  total: number;
  verified: number;
  /** Index of the segment being encoded, if any. */
  current: number | null;
  /** Percent of the file's media time done (persisted progress, else verified segments). */
  percent: number;
  /** Media seconds still to encode. */
  remainingSecs: number;
  /** Estimated wall-clock seconds left, from the speed of the verified segments. */
  etaSecs: number | null;
}

/** Per-segment progress and ETA for one segmented job (null when not segmented). */
export function buildSegmentStatus(job: Job, segs: JobSegment[]): SegmentStatus | null {
  if (segs.length === 0) return null;
  const totalSecs = Math.max(0, ...segs.map((s) => s.endSecs));
  const done = segs.filter((s) => s.state === "verified");
  const verifiedSecs = done.reduce((n, s) => n + (s.endSecs - s.startSecs), 0);
  const fromSegments = totalSecs > 0 ? (verifiedSecs / totalSecs) * 100 : 0;
  const percent = Math.max(fromSegments, job.progressPct ?? 0);
  const remainingSecs = Math.max(0, totalSecs * (1 - percent / 100));
  let mediaSecs = 0;
  let wallSecs = 0;
  for (const s of done) {
    if (s.startedAt === undefined || s.updatedAt <= s.startedAt) continue;
    mediaSecs += s.endSecs - s.startSecs;
    wallSecs += (s.updatedAt - s.startedAt) / 1000;
  }
  const speed = wallSecs > 0 ? mediaSecs / wallSecs : 0;
  const current = segs.find((s) => s.state === "encoding");
  return {
    sourcePath: job.sourcePath,
    jobState: job.state,
    total: segs.length,
    verified: done.length,
    current: current ? current.idx : null,
    percent: Math.min(100, Math.round(percent * 10) / 10),
    remainingSecs: Math.round(remainingSecs),
    etaSecs: speed > 0 ? Math.round(remainingSecs / speed) : null,
  };
}

/** "1h 02m", "4m 05s", "12s" */
export function formatDuration(secs: number): string {
  const s = Math.max(0, Math.round(secs));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return `${String(h)}h ${String(m).padStart(2, "0")}m`;
  if (m > 0) return `${String(m)}m ${String(r).padStart(2, "0")}s`;
  return `${String(r)}s`;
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
  let segments: SegmentStatus | null = null;
  const candidates = [
    ...(running ? [running] : []),
    ...jobs.filter((j) => j.state === "interrupted" || j.state === "pending").reverse(),
  ];
  for (const j of candidates) {
    segments = buildSegmentStatus(j, store.getJobSegments(j.id));
    if (segments) break;
  }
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
    segments,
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
  if (s.segments) {
    const g = s.segments;
    const cur = g.current !== null ? `, encoding segment ${String(g.current + 1)}` : "";
    const eta =
      g.etaSecs !== null
        ? `, ${s.current ? "ETA" : "remaining at last speed"} ${formatDuration(g.etaSecs)}`
        : "";
    lines.push(
      `Segments: ${String(g.verified)}/${String(g.total)} verified${cur} (${g.percent.toFixed(1)}% of ${basename(g.sourcePath)}${eta})`,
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
