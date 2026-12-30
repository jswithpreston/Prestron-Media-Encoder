import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  acquireInstanceLock,
  getForeignLockedRootChecker,
  getInstanceLockPath,
  getLockHolderPid,
  HEARTBEAT_STALE_MS,
} from "../../../../src/core/jobs/instanceLock.js";
import { getProcessStartTime } from "../../../../src/core/jobs/processIdentity.js";

/** Write a lock that looks like it belongs to another live process (our parent). */
function writeForeignLock(root: string, opts: { heartbeatAt?: number; verified?: boolean }): void {
  const pid = process.ppid;
  const start = opts.verified === true ? getProcessStartTime(pid) : null;
  const head = start ? `${String(pid)} ${start}` : String(pid);
  const hb = opts.heartbeatAt !== undefined ? `heartbeat ${String(opts.heartbeatAt)}\n` : "";
  writeFileSync(getInstanceLockPath(root), `${head}\n${hb}root ${root}\n`);
}

describe("instance lock heartbeat", () => {
  let base: string;
  let root: string;
  const savedState = process.env["XDG_STATE_HOME"];

  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), "prestron-hb-"));
    process.env["XDG_STATE_HOME"] = join(base, "state");
    root = join(base, "media");
    await mkdir(root, { recursive: true });
  });

  afterEach(async () => {
    if (savedState === undefined) delete process.env["XDG_STATE_HOME"];
    else process.env["XDG_STATE_HOME"] = savedState;
    await rm(base, { recursive: true, force: true });
  });

  it("writes pid, heartbeat and root into the lock file", () => {
    const before = Date.now();
    const lock = acquireInstanceLock(root, { heartbeatIntervalMs: 0 });
    try {
      const lines = readFileSync(lock.lockPath, "utf8").split("\n");
      expect(lines[0]?.split(" ")[0]).toBe(String(process.pid));
      const hb = Number(/^heartbeat (\d+)$/m.exec(lines.join("\n"))?.[1]);
      expect(hb).toBeGreaterThanOrEqual(before);
      expect(lines).toContain(`root ${root}`);
    } finally {
      lock.release();
    }
  });

  it("refreshes the heartbeat on a timer while held and stops after release", async () => {
    const lock = acquireInstanceLock(root, { heartbeatIntervalMs: 20 });
    const read = (): number =>
      Number(/^heartbeat (\d+)$/m.exec(readFileSync(lock.lockPath, "utf8"))?.[1]);
    const first = read();
    await new Promise((r) => setTimeout(r, 120));
    expect(read()).toBeGreaterThan(first);
    lock.release();
    expect(() => readFileSync(lock.lockPath)).toThrow();
  });

  it("does not refresh a lock that another process has taken over", () => {
    const lock = acquireInstanceLock(root, { heartbeatIntervalMs: 0 });
    writeForeignLock(root, { heartbeatAt: 1 });
    lock.refreshHeartbeat();
    expect(readFileSync(lock.lockPath, "utf8")).toContain("heartbeat 1\n");
    lock.release();
  });

  it("treats an unverifiable live holder with an old heartbeat as stale", () => {
    writeForeignLock(root, { heartbeatAt: Date.now() - HEARTBEAT_STALE_MS - 1000 });
    expect(getLockHolderPid(root)).toBeNull();
    const lock = acquireInstanceLock(root, { heartbeatIntervalMs: 0 });
    expect(lock.held).toBe(true);
    lock.release();
  });

  it("honours an unverifiable live holder while its heartbeat is fresh", () => {
    writeForeignLock(root, { heartbeatAt: Date.now() });
    expect(getLockHolderPid(root)).toBe(process.ppid);
    expect(acquireInstanceLock(root, { heartbeatIntervalMs: 0 }).held).toBe(false);
  });

  it("keeps the PID-only rule for legacy locks without a heartbeat", () => {
    writeForeignLock(root, {});
    expect(getLockHolderPid(root)).toBe(process.ppid);
  });

  it.runIf(getProcessStartTime(process.ppid) !== null)(
    "never ages out a holder whose identity is verified via /proc",
    () => {
      writeForeignLock(root, { heartbeatAt: 1, verified: true });
      expect(getLockHolderPid(root)).toBe(process.ppid);
    },
  );

  it("foreign-lock checker reports roots held by other live instances only", async () => {
    const other = join(base, "other");
    const stale = join(base, "stale");
    await mkdir(other);
    await mkdir(stale);
    writeForeignLock(other, { heartbeatAt: Date.now() });
    writeFileSync(getInstanceLockPath(stale), "999999999\n");
    const own = acquireInstanceLock(root, { heartbeatIntervalMs: 0 });
    try {
      const isForeign = getForeignLockedRootChecker();
      expect(isForeign(other)).toBe(true);
      expect(isForeign(stale)).toBe(false);
      expect(isForeign(root)).toBe(false);
    } finally {
      own.release();
    }
  });
});
