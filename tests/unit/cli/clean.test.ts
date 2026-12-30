import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, mkdir, writeFile, rm, stat, utimes } from "node:fs/promises";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSqliteJournalStore } from "../../../src/core/jobs/sqliteJournalStore.js";
import type { JournalStore, JobState } from "../../../src/core/jobs/journalStore.js";
import { acquireInstanceLock, getInstanceLockPath } from "../../../src/core/jobs/instanceLock.js";
import { formatClean, makeCleanCommand, planClean, runClean } from "../../../src/cli/clean.js";

let base: string;
let root: string;
let encoded: string;
let store: JournalStore;
const savedState = process.env["XDG_STATE_HOME"];

function addJob(name: string, state: JobState) {
  const batch =
    store.getActiveBatch(root) ??
    store.createBatch({ rootPath: root, createdAt: 1, status: "active", optionsJson: "{}" });
  return store.createJob({
    batchId: batch.id,
    sourcePath: join(root, name),
    sourceSize: 1,
    sourceMtimeMs: 1,
    outputPath: join(encoded, name),
    state,
    planJson: "{}",
    attempts: 0,
  });
}

async function aged(path: string, content = "x"): Promise<string> {
  await writeFile(path, content);
  const past = new Date(Date.now() - 3_600_000);
  await utimes(path, past, past);
  return path;
}

const exists = (p: string) =>
  stat(p).then(
    () => true,
    () => false,
  );

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "prestron-clean-"));
  process.env["XDG_STATE_HOME"] = join(base, "state");
  root = join(base, "media");
  encoded = join(root, "Prestron-Encoded");
  await mkdir(encoded, { recursive: true });
  store = createSqliteJournalStore(":memory:");
});

afterEach(async () => {
  store.close();
  if (savedState === undefined) delete process.env["XDG_STATE_HOME"];
  else process.env["XDG_STATE_HOME"] = savedState;
  await rm(base, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("clean planning and apply", () => {
  it("previews without deleting, then removes orphans and stale rows with apply", async () => {
    await writeFile(join(root, "kept.mkv"), "src");
    const kept = addJob("kept.mkv", "done");
    const gone = addJob("gone.mkv", "failed");
    const knownPart = join(encoded, "kept.mkv.part"); // journal-known: age irrelevant
    await writeFile(knownPart, "p");
    const oldOrphan = await aged(join(encoded, "old.mkv.part"));
    const youngOrphan = join(encoded, "young.mkv.part");
    await writeFile(youngOrphan, "y");

    const preview = await runClean(store, root);
    expect(preview.dryRun).toBe(true);
    expect(preview.orphanParts.map((p) => p.path).sort()).toEqual([knownPart, oldOrphan].sort());
    expect(preview.staleJobs).toEqual([
      { id: gone.id, sourcePath: gone.sourcePath, state: "failed" },
    ]);
    expect(await exists(oldOrphan)).toBe(true);
    expect(store.getJob(gone.id)).toBeDefined();
    expect(formatClean(preview)).toContain("Re-run with --yes");

    const done = await runClean(store, root, { apply: true });
    expect(done.removedParts.sort()).toEqual([knownPart, oldOrphan].sort());
    expect(done.removedJobs).toEqual([gone.sourcePath]);
    expect(await exists(oldOrphan)).toBe(false);
    expect(await exists(youngOrphan)).toBe(true);
    expect(store.getJob(gone.id)).toBeUndefined();
    expect(store.getJob(kept.id)).toBeDefined();
    expect(formatClean(done)).toContain("Removed 2 orphan .part file(s)");
  });

  it("never touches jobs left in encoding/verifying or their .part files", async () => {
    const job = addJob("crashed.mkv", "pending"); // source does not exist either
    store.transitionJobState(job.id, "pending", "encoding");
    const part = await aged(`${job.outputPath}.part`);
    const r = await runClean(store, root, { apply: true });
    expect(r.activeJobsKept).toEqual([job.sourcePath]);
    expect(r.staleJobs).toEqual([]);
    expect(await exists(part)).toBe(true);
    expect(store.getJob(job.id)?.state).toBe("encoding");
    expect(formatClean(r)).toContain("prestron resume");
  });

  it("skips subtrees locked by another live instance", async () => {
    const sub = join(root, "Show");
    await mkdir(join(sub, "Prestron-Encoded"), { recursive: true });
    const part = await aged(join(sub, "Prestron-Encoded", "ep.mkv.part"));
    writeFileSync(
      getInstanceLockPath(sub),
      `${String(process.ppid)}\nheartbeat ${String(Date.now())}\nroot ${sub}\n`,
    );
    const plan = await planClean(store, root);
    expect(plan.orphanParts).toEqual([]);
    expect(await exists(part)).toBe(true);
  });

  it("can rebuild done rows from outputs (preview then apply)", async () => {
    await writeFile(join(root, "film.mkv"), "src");
    await writeFile(join(encoded, "film.mkv"), "out");
    const preview = await runClean(store, root, { rebuildJournal: true });
    expect(preview.rebuild?.rebuilt).toHaveLength(1);
    expect(store.getJobsForRoot(root)).toEqual([]);
    const applied = await runClean(store, root, { rebuildJournal: true, apply: true });
    expect(applied.rebuild?.batchId).not.toBeNull();
    expect(store.getJobsForRoot(root)[0]?.state).toBe("done");
  });
});

describe("clean command", () => {
  async function run(args: string[]): Promise<string> {
    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((m: unknown) => {
      out.push(String(m));
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const cmd = makeCleanCommand();
    cmd.exitOverride();
    await cmd.parseAsync(["node", "clean", ...args]);
    return out.join("\n");
  }

  it("defaults to preview and emits JSON; --yes deletes; --dry-run wins over --yes", async () => {
    const db = join(base, "journal.db");
    const orphan = await aged(join(encoded, "x.mkv.part"));

    const preview = JSON.parse(await run([root, "--db", db, "--json"])) as {
      dryRun: boolean;
      orphanParts: { path: string }[];
    };
    expect(preview.dryRun).toBe(true);
    expect(preview.orphanParts.map((p) => p.path)).toEqual([orphan]);
    expect(await exists(orphan)).toBe(true);

    await run([root, "--db", db, "--yes", "--dry-run"]);
    expect(await exists(orphan)).toBe(true);

    const text = await run([root, "--db", db, "--yes"]);
    expect(text).toContain("Removed 1 orphan .part file(s)");
    expect(await exists(orphan)).toBe(false);
    // Lock released afterwards.
    const lock = acquireInstanceLock(root, { heartbeatIntervalMs: 0 });
    expect(lock.held).toBe(true);
    lock.release();
  });

  it("refuses with exit 2 when another instance holds the folder lock", async () => {
    const db = join(base, "journal.db");
    const orphan = await aged(join(encoded, "x.mkv.part"));
    writeFileSync(
      getInstanceLockPath(root),
      `${String(process.ppid)}\nheartbeat ${String(Date.now())}\nroot ${root}\n`,
    );
    await expect(run([root, "--db", db, "--yes"])).rejects.toMatchObject({ exitCode: 2 });
    expect(await exists(orphan)).toBe(true);
  });

  it("rejects a path that is not a directory", async () => {
    await expect(run([join(base, "nope"), "--db", join(base, "j.db")])).rejects.toMatchObject({
      exitCode: 2,
    });
  });
});
