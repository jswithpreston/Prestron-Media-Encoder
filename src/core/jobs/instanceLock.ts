/**
 * Per-folder instance lock.
 *
 * Prevents two Prestron instances from encoding the same folder simultaneously.
 *
 * The lock is a file in the XDG state directory, keyed by a hash of the
 * realpath of the root. The file is created atomically with its content already
 * written (temp file + hard link, falling back to O_EXCL + fd write), so a
 * reader never sees a half-written lock. Stale locks (dead holder, or recycled
 * PID with a different start time) are reclaimed under a short-lived guard lock
 * so two reclaimers cannot both win. Empty/garbage lock files are treated as
 * stale only after a short grace period.
 */

import {
  openSync,
  closeSync,
  unlinkSync,
  writeSync,
  readFileSync,
  mkdirSync,
  linkSync,
  realpathSync,
  statSync,
  chmodSync,
  constants,
} from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import { getXdgPathsEnsured } from "../../platform/xdg.js";
import { getProcessStartTime, isPidAlive } from "./processIdentity.js";

const LOCK_DIR_NAME = "locks";
/** Garbage/empty lock files younger than this are assumed to be mid-creation. */
const GARBAGE_GRACE_MS = 2000;
/** A reclaim guard older than this is considered abandoned. */
const GUARD_STALE_MS = 10_000;

/** Resolve a root to its canonical path so symlinked/relative spellings share one lock. */
function canonicalRoot(rootPath: string): string {
  try {
    return realpathSync(rootPath);
  } catch {
    return resolve(rootPath);
  }
}

/** Hash a root path to a short, filesystem-safe lock name. */
function rootPathHash(rootPath: string): string {
  return createHash("sha256").update(canonicalRoot(rootPath)).digest("hex").slice(0, 16);
}

/** Path of the lock file for a root (does not create anything except the lock dir). */
export function getInstanceLockPath(rootPath: string): string {
  const xdg = getXdgPathsEnsured();
  const lockDir = join(xdg.log, LOCK_DIR_NAME);
  try {
    mkdirSync(lockDir, { recursive: true, mode: 0o700 });
  } catch {
    /* surfaced later when the lock file is created */
  }
  return join(lockDir, `${rootPathHash(rootPath)}.lock`);
}

interface LockContent {
  pid: number | null;
  startTime: string | null;
}

function parseLock(raw: string): LockContent {
  const [pidTok, startTok] = raw.trim().split(/\s+/);
  const pid = pidTok !== undefined && /^\d+$/.test(pidTok) ? Number(pidTok) : null;
  return { pid, startTime: startTok !== undefined && /^\d+$/.test(startTok) ? startTok : null };
}

function readLock(lockPath: string): { content: LockContent; ageMs: number } | null {
  try {
    const raw = readFileSync(lockPath, "utf8");
    const ageMs = Date.now() - statSync(lockPath).mtimeMs;
    return { content: parseLock(raw), ageMs };
  } catch {
    return null;
  }
}

/** Decide whether an existing lock is stale. */
function isStale(lock: { content: LockContent; ageMs: number }): boolean {
  const { pid, startTime } = lock.content;
  if (pid === null) return lock.ageMs > GARBAGE_GRACE_MS;
  if (!isPidAlive(pid)) return true;
  if (startTime !== null) {
    const live = getProcessStartTime(pid);
    if (live !== null && live !== startTime) return true; // PID recycled
  }
  return false;
}

function ownContent(): string {
  const start = getProcessStartTime(process.pid);
  return start ? `${String(process.pid)} ${start}\n` : `${String(process.pid)}\n`;
}

/** Atomically create `target` with full content. Returns false if it already exists. */
function createLockFile(target: string): boolean {
  const content = ownContent();
  const tmp = `${target}.${String(process.pid)}.${randomBytes(4).toString("hex")}.tmp`;
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try {
    writeSync(fd, content);
  } finally {
    closeSync(fd);
  }
  try {
    linkSync(tmp, target);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST") return false;
    // Filesystem without hard links: fall back to O_EXCL + write.
    try {
      const fd2 = openSync(
        target,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
        0o600,
      );
      try {
        writeSync(fd2, content);
      } finally {
        closeSync(fd2);
      }
      return true;
    } catch (err2) {
      if ((err2 as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw err2;
    }
  } finally {
    try {
      unlinkSync(tmp);
    } catch {
      /* ignore */
    }
  }
}

/** Reclaim a stale lock, serialised by a guard file. Returns true if we now hold the lock. */
function reclaimStale(lockPath: string): boolean {
  const guard = `${lockPath}.reclaim`;
  let guardFd: number;
  try {
    guardFd = openSync(guard, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  } catch {
    // Someone else is reclaiming; drop an abandoned guard so the next attempt can proceed.
    try {
      if (Date.now() - statSync(guard).mtimeMs > GUARD_STALE_MS) unlinkSync(guard);
    } catch {
      /* ignore */
    }
    return false;
  }
  try {
    closeSync(guardFd);
    // Re-check under the guard: the lock may have been replaced by a live one.
    const lock = readLock(lockPath);
    if (lock !== null && !isStale(lock)) return false;
    try {
      unlinkSync(lockPath);
    } catch {
      /* already gone */
    }
    return createLockFile(lockPath);
  } finally {
    try {
      unlinkSync(guard);
    } catch {
      /* ignore */
    }
  }
}

export interface InstanceLock {
  /** True when this instance holds the lock. */
  held: boolean;
  /** Release the lock (delete the lock file). No-op if not held. */
  release: () => void;
  /** Path of the lock file (for diagnostics). */
  lockPath: string;
}

/**
 * PID of another live instance holding the lock for `rootPath`, or null when
 * the lock is free, stale, or held by this process.
 */
export function getLockHolderPid(rootPath: string): number | null {
  const lock = readLock(getInstanceLockPath(rootPath));
  if (lock === null || lock.content.pid === null) return null;
  if (lock.content.pid === process.pid) return null;
  return isStale(lock) ? null : lock.content.pid;
}

/**
 * Try to acquire a per-folder instance lock.
 *
 * @param rootPath - The root directory being encoded.
 * @returns An {@link InstanceLock}. If `held` is false, another instance is
 *          actively encoding this folder and the caller should abort.
 */
export function acquireInstanceLock(rootPath: string): InstanceLock {
  const lockPath = getInstanceLockPath(rootPath);
  let held = false;
  try {
    held = createLockFile(lockPath);
    if (!held) {
      const lock = readLock(lockPath);
      if (lock === null) {
        // Vanished between create and read: one more attempt.
        held = createLockFile(lockPath);
      } else if (isStale(lock)) {
        held = reclaimStale(lockPath);
      }
    }
  } catch {
    held = false;
  }
  if (held) {
    try {
      chmodSync(lockPath, 0o600);
    } catch {
      /* ignore */
    }
  }

  const release = (): void => {
    if (!held) return;
    held = false;
    // Only remove the file if it is still ours.
    const lock = readLock(lockPath);
    if (lock !== null && lock.content.pid !== null && lock.content.pid !== process.pid) return;
    try {
      unlinkSync(lockPath);
    } catch {
      /* ignore */
    }
  };

  return {
    get held() {
      return held;
    },
    release,
    lockPath,
  };
}
