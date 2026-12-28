/**
 * Process identity helpers used by crash recovery and the instance lock.
 *
 * PIDs are recycled by the OS, so a PID recorded in the journal must never be
 * signalled unless the live process can be shown to be the one we started.
 * Identity checks rely on /proc and are therefore Linux-only; on other
 * platforms callers must fall back to "do not signal, just clear".
 */

import { readFileSync, existsSync } from "node:fs";

/** True when /proc based identity checks are available. */
export function procIdentitySupported(): boolean {
  return process.platform === "linux" && existsSync("/proc/self/stat");
}

/** Reject PIDs that must never be signalled (0, 1, negatives, non-integers, ourselves). */
export function isSignalablePid(pid: number): boolean {
  return Number.isInteger(pid) && pid > 1 && pid !== process.pid;
}

/** Check whether a PID currently exists (signal 0). EPERM means it exists. */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Process start time (clock ticks since boot, as a string) from /proc/<pid>/stat, or null. */
export function getProcessStartTime(pid: number): string | null {
  if (!procIdentitySupported() || !Number.isInteger(pid) || pid <= 0) return null;
  try {
    const stat = readFileSync(`/proc/${String(pid)}/stat`, "utf8");
    // The comm field (2nd) may contain spaces/parens; fields resume after the last ')'.
    const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    // rest[0] is field 3 (state); starttime is field 22 -> index 19.
    const start = rest[19];
    return start !== undefined && /^\d+$/.test(start) ? start : null;
  } catch {
    return null;
  }
}

/** argv of a process from /proc/<pid>/cmdline, or null when unreadable. */
export function getProcessCmdline(pid: number): string[] | null {
  if (!procIdentitySupported() || !Number.isInteger(pid) || pid <= 0) return null;
  try {
    return readFileSync(`/proc/${String(pid)}/cmdline`, "utf8")
      .split("\0")
      .filter((s) => s.length > 0);
  } catch {
    return null;
  }
}

export type IdentityResult = "match" | "mismatch" | "gone" | "unsupported";

/**
 * Verify that `pid` is the ffmpeg process that writes `partPath`.
 *
 * - "gone": no such process (nothing to signal).
 * - "unsupported": identity cannot be established (non-Linux) -> do not signal.
 * - "mismatch": process exists but is not ours (PID reuse) -> do not signal.
 * - "match": cmdline contains the .part path and, when recorded, the start time matches.
 */
export function verifyFfmpegIdentity(
  pid: number,
  partPath: string,
  recordedStartTime?: string | null,
): IdentityResult {
  if (!isSignalablePid(pid)) return "mismatch";
  if (!procIdentitySupported()) return "unsupported";
  if (!isPidAlive(pid)) return "gone";
  const argv = getProcessCmdline(pid);
  if (argv === null) return existsSync(`/proc/${String(pid)}`) ? "mismatch" : "gone";
  if (!argv.some((a) => a.includes(partPath))) return "mismatch";
  if (recordedStartTime) {
    const live = getProcessStartTime(pid);
    if (live !== null && live !== recordedStartTime) return "mismatch";
  }
  return "match";
}
