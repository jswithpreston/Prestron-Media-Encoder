import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { statSync, writeFileSync, utimesSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { acquireInstanceLock, getLockHolderPid } from "../../../../src/core/jobs/instanceLock.js";

describe("instanceLock", () => {
  let base: string;
  let root: string;
  const savedState = process.env["XDG_STATE_HOME"];

  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), "prestron-lock-"));
    process.env["XDG_STATE_HOME"] = join(base, "state");
    root = join(base, "media");
  });

  afterEach(async () => {
    if (savedState === undefined) delete process.env["XDG_STATE_HOME"];
    else process.env["XDG_STATE_HOME"] = savedState;
    await rm(base, { recursive: true, force: true });
  });

  it("is exclusive and releasable, with private permissions", () => {
    const a = acquireInstanceLock(root);
    expect(a.held).toBe(true);
    expect((statSync(a.lockPath).mode & 0o777).toString(8)).toBe("600");
    expect(acquireInstanceLock(root).held).toBe(false);
    a.release();
    expect(a.held).toBe(false);
    const b = acquireInstanceLock(root);
    expect(b.held).toBe(true);
    b.release();
  });

  it("reclaims a lock whose holder pid is dead", () => {
    const a = acquireInstanceLock(root);
    writeFileSync(a.lockPath, "999999999\n");
    const b = acquireInstanceLock(root);
    expect(b.held).toBe(true);
    b.release();
  });

  it("does not treat a fresh empty lock as stale, but does after the grace period", () => {
    const a = acquireInstanceLock(root);
    writeFileSync(a.lockPath, "");
    expect(acquireInstanceLock(root).held).toBe(false);
    const old = new Date(Date.now() - 60_000);
    utimesSync(a.lockPath, old, old);
    const b = acquireInstanceLock(root);
    expect(b.held).toBe(true);
    b.release();
  });

  it("does not delete a lock it no longer owns on release", () => {
    const a = acquireInstanceLock(root);
    writeFileSync(a.lockPath, `${String(process.ppid)}\n`);
    a.release();
    expect(() => statSync(a.lockPath)).not.toThrow();
    unlinkSync(a.lockPath);
  });

  it("reports another live holder but not itself", () => {
    const a = acquireInstanceLock(root);
    expect(getLockHolderPid(root)).toBeNull();
    writeFileSync(a.lockPath, `${String(process.ppid)}\n`);
    expect(getLockHolderPid(root)).toBe(process.ppid);
    unlinkSync(a.lockPath);
  });
});
