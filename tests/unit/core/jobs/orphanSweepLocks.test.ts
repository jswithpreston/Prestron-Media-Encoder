import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, mkdir, writeFile, utimes, stat } from "node:fs/promises";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createSqliteJournalStore } from "../../../../src/core/jobs/sqliteJournalStore.js";
import type { JournalStore } from "../../../../src/core/jobs/journalStore.js";
import { recoverFolder } from "../../../../src/core/jobs/recovery.js";
import { getInstanceLockPath } from "../../../../src/core/jobs/instanceLock.js";

function lockAsOtherInstance(root: string): void {
  writeFileSync(
    getInstanceLockPath(root),
    `${String(process.ppid)}\nheartbeat ${String(Date.now())}\nroot ${root}\n`,
  );
}

async function oldPart(path: string): Promise<void> {
  await writeFile(path, "x");
  const past = new Date(Date.now() - 3_600_000);
  await utimes(path, past, past);
}

describe("orphan .part sweep vs other instances' locks", () => {
  let base: string;
  let root: string;
  let sub: string;
  let store: JournalStore;
  const savedState = process.env["XDG_STATE_HOME"];

  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), "prestron-sweep-"));
    process.env["XDG_STATE_HOME"] = join(base, "state");
    root = join(base, "library");
    sub = join(root, "Show");
    await mkdir(join(root, "Prestron-Encoded"), { recursive: true });
    await mkdir(join(sub, "Season 1", "Prestron-Encoded"), { recursive: true });
    store = createSqliteJournalStore(":memory:");
  });

  afterEach(async () => {
    store.close();
    if (savedState === undefined) delete process.env["XDG_STATE_HOME"];
    else process.env["XDG_STATE_HOME"] = savedState;
    await rm(base, { recursive: true, force: true });
  });

  it("skips a descendant subtree locked by another live instance", async () => {
    const inLocked = join(sub, "Season 1", "Prestron-Encoded", "ep1.mkv.part");
    const free = join(root, "Prestron-Encoded", "movie.mkv.part");
    await oldPart(inLocked);
    await oldPart(free);
    lockAsOtherInstance(sub);

    const report = await recoverFolder(store, root);
    expect(report.stalePartFilesRemoved).toEqual([free]);
    expect((await stat(inLocked)).size).toBe(1);
  });

  it("sweeps the subtree once that lock is gone or stale", async () => {
    const inSub = join(sub, "Season 1", "Prestron-Encoded", "ep1.mkv.part");
    await oldPart(inSub);
    writeFileSync(getInstanceLockPath(sub), "999999999\n"); // dead holder
    const report = await recoverFolder(store, root);
    expect(report.stalePartFilesRemoved).toContain(inSub);
  });

  it("sweeps nothing when an ancestor folder is locked by another instance", async () => {
    const inSub = join(sub, "Season 1", "Prestron-Encoded", "ep1.mkv.part");
    await oldPart(inSub);
    lockAsOtherInstance(root);
    const report = await recoverFolder(store, sub);
    expect(report.stalePartFilesRemoved).toEqual([]);
    expect((await stat(inSub)).size).toBe(1);
  });
});
