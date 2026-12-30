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
 *
 * Lock file format (line 1 is the legacy format and is always first):
 *
 *   <pid> [<startTime>]
 *   heartbeat <unix-ms>
 *   root <canonical root path>
 *
 * The holder refreshes the heartbeat every {@link HEARTBEAT_INTERVAL_MS} while
 * the lock is held. Where the holder's identity cannot be verified (no /proc,
 * e.g. macOS, or no recorded start time) a live PID alone is not trusted
 * forever: the lock is stale once its heartbeat is older than
 * {@link HEARTBEAT_STALE_MS}. Locks without a heartbeat line (written by older
 * versions) keep the PID-only rule.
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
  renameSync,
  readdirSync,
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
/** How often a held lock refreshes its heartbeat. */
export const HEARTBEAT_INTERVAL_MS = 30_000;
/** A heartbeat older than this marks an unverifiable lock as stale. */
export const HEARTBEAT_STALE_MS = 5 * 60_000;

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

function getLockDir(): string {
  const xdg = getXdgPathsEnsured();
  const lockDir = join(xdg.log, LOCK_DIR_NAME);
  try {
    mkdirSync(lockDir, { recursive: true, mode: 0o700 });
  } catch {
    /* surfaced later when the lock file is created */
  }
  return lockDir;
}

/** Path of the lock file for a root (does not create anything except the lock dir). */
export function getInstanceLockPath(rootPath: string): string {
  return join(getLockDir(), `${rootPathHash(rootPath)}.lock`);
}

interface LockContent {
  pid: number | null;
  startTime: string | null;
  /** Unix ms of the holder's last heartbeat, or null for legacy locks. */
  heartbeatAt: number | null;
  /** Canonical root the lock protects, or null for legacy locks. */
  root: string | null;
}

function parseLock(raw: string): LockContent {
  const lines = raw.split("\n");
  const [pidTok, startTok] = (lines[0] ?? "").trim().split(/\s+/);
  const pid = pidTok !== undefined && /^\d+$/.test(pidTok) ? Number(pidTok) : null;
  let heartbeatAt: number | null = null;
  let root: string | null = null;
  for (const line of lines.slice(1)) {
    const m = /^(\w+) (.*)$/.exec(line);
    if (!m) continue;
    const [, key, value = ""] = m;
    if (key === "heartbeat" && /^\d+$/.test(value)) heartbeatAt = Number(value);
    else if (key === "root" && value.length > 0) root = value;
  }
  return {
    pid,
    startTime: startTok !== undefined && /^\d+$/.test(startTok) ? startTok : null,
    heartbeatAt,
    root,
  };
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
  const live = startTime !== null ? getProcessStartTime(pid) : null;
  if (live !== null) return live !== startTime; // verified identity: stale only if PID recycled
  // Identity cannot be verified (no /proc or no recorded start time): trust the
  // live PID only while the holder keeps its heartbeat fresh.
  const { heartbeatAt } = lock.content;
  return heartbeatAt !== null && Date.now() - heartbeatAt > HEARTBEAT_STALE_MS;
}

function ownContent(rootPath: string): string {
  const start = getProcessStartTime(process.pid);
  const head = start ? `${String(process.pid)} ${start}` : String(process.pid);
  return `${head}\nheartbeat ${String(Date.now())}\nroot ${canonicalRoot(rootPath)}\n`;
}

/** Atomically create `target` with full content. Returns false if it already exists. */
function createLockFile(target: string, rootPath: string): boolean {
  const content = ownContent(rootPath);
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
function reclaimStale(lockPath: string, rootPath: string): boolean {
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
    return createLockFile(lockPath, rootPath);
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
  /** Rewrite the heartbeat now (also done automatically on a timer). */
  refreshHeartbeat: () => void;
}

export interface AcquireLockOptions {
  /** Heartbeat refresh interval in ms; 0 disables the timer. Default 30s. */
  heartbeatIntervalMs?: number;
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
 * Snapshot of live locks held by OTHER instances, for sweeps that walk a tree.
 * Returns a predicate telling whether a directory is the root of such a lock.
 * Reads the lock directory once; with no foreign locks the predicate is free.
 */
export function getForeignLockedRootChecker(): (dir: string) => boolean {
  const lockDir = getLockDir();
  const hashes = new Set<string>();
  let names: string[];
  try {
    names = readdirSync(lockDir);
  } catch {
    names = [];
  }
  for (const name of names) {
    if (!name.endsWith(".lock")) continue;
    const lock = readLock(join(lockDir, name));
    if (lock === null || lock.content.pid === process.pid) continue;
    if (lock.content.pid !== null && isStale(lock)) continue;
    // Garbage/empty locks within the grace period may be mid-creation: honour them.
    if (lock.content.pid === null && lock.ageMs > GARBAGE_GRACE_MS) continue;
    hashes.add(name.slice(0, -".lock".length));
  }
  if (hashes.size === 0) return () => false;
  return (dir: string) => hashes.has(rootPathHash(dir));
}

/**
 * Try to acquire a per-folder instance lock.
 *
 * @param rootPath - The root directory being encoded.
 * @returns An {@link InstanceLock}. If `held` is false, another instance is
 *          actively encoding this folder and the caller should abort.
 */
export function acquireInstanceLock(
  rootPath: string,
  options: AcquireLockOptions = {},
): InstanceLock {
  const lockPath = getInstanceLockPath(rootPath);
  let held = false;
  try {
    held = createLockFile(lockPath, rootPath);
    if (!held) {
      const lock = readLock(lockPath);
      if (lock === null) {
        // Vanished between create and read: one more attempt.
        held = createLockFile(lockPath, rootPath);
      } else if (isStale(lock)) {
        held = reclaimStale(lockPath, rootPath);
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

  /** Atomically rewrite the lock with a fresh heartbeat, only while it is still ours. */
  const refreshHeartbeat = (): void => {
    if (!held) return;
    const lock = readLock(lockPath);
    if (lock?.content.pid !== process.pid) return;
    const tmp = `${lockPath}.${String(process.pid)}.${randomBytes(4).toString("hex")}.hb`;
    try {
      const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
      try {
        writeSync(fd, ownContent(rootPath));
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, lockPath);
    } catch {
      try {
        unlinkSync(tmp);
      } catch {
        /* ignore */
      }
    }
  };

  const intervalMs = options.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS;
  let timer: NodeJS.Timeout | undefined;
  if (held && intervalMs > 0) {
    timer = setInterval(refreshHeartbeat, intervalMs);
    timer.unref();
  }

  const release = (): void => {
    if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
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
    refreshHeartbeat,
  };
}
