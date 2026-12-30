/**
 * Removal of a job's segment checkpoints (directory + journal rows).
 */

import { existsSync } from "node:fs";
import { rm, rmdir } from "node:fs/promises";
import { basename, dirname } from "node:path";
import type { JournalStore } from "../jobs/journalStore.js";
import { SEGMENTS_DIR_NAME } from "./plan.js";

/** True when `dir` looks like `<...>/.prestron-segments/<jobId>` (guards the recursive rm). */
export function isSegmentDir(dir: string, jobId?: string): boolean {
  const name = basename(dir);
  if (basename(dirname(dir)) !== SEGMENTS_DIR_NAME) return false;
  if (!/^[A-Za-z0-9-]+$/.test(name)) return false;
  return jobId === undefined || name === jobId;
}

/**
 * Delete a job's segment directory (from its journal rows and/or `knownDir`) and rows.
 * Returns the directories removed. Never throws for filesystem errors.
 */
export async function removeJobSegments(
  store: JournalStore,
  jobId: string,
  knownDir?: string,
): Promise<string[]> {
  const dirs = new Set<string>();
  for (const s of store.getJobSegments(jobId)) dirs.add(dirname(s.partPath));
  if (knownDir) dirs.add(knownDir);
  const removed: string[] = [];
  for (const dir of dirs) {
    if (!isSegmentDir(dir, jobId) || !existsSync(dir)) continue;
    try {
      await rm(dir, { recursive: true, force: true });
      removed.push(dir);
    } catch {
      /* best effort */
    }
    try {
      await rmdir(dirname(dir)); // the shared .prestron-segments dir, only when now empty
    } catch {
      /* not empty or already gone */
    }
  }
  store.deleteJobSegments(jobId);
  return removed;
}
