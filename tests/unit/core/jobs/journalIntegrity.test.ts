import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, mkdir, writeFile, readdir, readFile } from "node:fs/promises";
import { openSync, writeSync, closeSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  createSqliteJournalStore,
  quarantineCorruptJournal,
} from "../../../../src/core/jobs/sqliteJournalStore.js";
import { rebuildJournalFromOutputs } from "../../../../src/core/jobs/journalRebuild.js";

describe("journal integrity check", () => {
  let dir: string;
  let dbPath: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "prestron-integrity-"));
    dbPath = join(dir, "journal.db");
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("opens a healthy journal without warnings", () => {
    const s = createSqliteJournalStore(dbPath);
    s.createBatch({ rootPath: "/x", createdAt: 1, status: "active", optionsJson: "{}" });
    s.close();
    const again = createSqliteJournalStore(dbPath);
    expect(again.warnings).toEqual([]);
    expect(again.getActiveBatch("/x")).toBeDefined();
    again.close();
  });

  it("moves a non-database file aside and starts a fresh journal with a warning", async () => {
    await writeFile(dbPath, "this is definitely not sqlite ".repeat(200));
    const s = createSqliteJournalStore(dbPath);
    try {
      expect(s.warnings?.join("\n")).toMatch(/corrupt.*moved to .*journal\.db\.corrupt-/s);
      expect(s.getActiveBatch("/x")).toBeUndefined();
      s.createBatch({ rootPath: "/x", createdAt: 1, status: "active", optionsJson: "{}" });
    } finally {
      s.close();
    }
    const backups = (await readdir(dir)).filter((n) => n.startsWith("journal.db.corrupt-"));
    expect(backups).toHaveLength(1);
    expect(await readFile(join(dir, backups[0] ?? ""), "utf8")).toContain("not sqlite");
  });

  it("detects page-level corruption via quick_check", () => {
    const s = createSqliteJournalStore(dbPath);
    const batch = s.createBatch({
      rootPath: "/r",
      createdAt: 1,
      status: "active",
      optionsJson: "{}",
    });
    for (let i = 0; i < 300; i++) {
      s.createJob({
        batchId: batch.id,
        sourcePath: `/r/${String(i)}-${"x".repeat(200)}.mkv`,
        sourceSize: i,
        sourceMtimeMs: i,
        outputPath: `/r/Prestron-Encoded/${String(i)}.mkv`,
        state: "pending",
        planJson: "{}",
        attempts: 0,
      });
    }
    s.pragma("wal_checkpoint=TRUNCATE");
    s.close();

    // Scribble over the second half of the file, leaving the header intact.
    const size = statSync(dbPath).size;
    const fd = openSync(dbPath, "r+");
    try {
      const junk = Buffer.alloc(Math.floor(size / 2), 0xa5);
      writeSync(fd, junk, 0, junk.length, Math.floor(size / 2) - 512);
    } finally {
      closeSync(fd);
    }

    const fresh = createSqliteJournalStore(dbPath);
    try {
      expect(fresh.warnings?.some((w) => w.includes("corrupt"))).toBe(true);
      expect(fresh.getJobsForRoot("/r")).toEqual([]);
    } finally {
      fresh.close();
    }
  });

  it("does not treat non-corruption open errors as corruption", async () => {
    const asDir = join(dir, "adir");
    await mkdir(asDir);
    expect(() => createSqliteJournalStore(asDir)).toThrow();
    expect((await readdir(dir)).some((n) => n.includes("corrupt"))).toBe(false);
  });

  it("quarantine moves -wal and -shm sidecars too", async () => {
    await writeFile(dbPath, "a");
    await writeFile(`${dbPath}-wal`, "b");
    await writeFile(`${dbPath}-shm`, "c");
    const backup = quarantineCorruptJournal(dbPath, new Date("2026-01-02T03:04:05.678Z"));
    expect(backup).toBe(`${dbPath}.corrupt-2026-01-02T03-04-05-678Z`);
    const names = await readdir(dir);
    expect(names.sort()).toEqual(
      [
        "journal.db.corrupt-2026-01-02T03-04-05-678Z",
        "journal.db.corrupt-2026-01-02T03-04-05-678Z-shm",
        "journal.db.corrupt-2026-01-02T03-04-05-678Z-wal",
      ].sort(),
    );
  });
});

describe("rebuildJournalFromOutputs", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "prestron-rebuild-"));
    const season = join(root, "Show", "Season 1");
    const enc = join(season, "Prestron-Encoded");
    await mkdir(enc, { recursive: true });
    await writeFile(join(season, "ep1.mkv"), "source-1");
    await writeFile(join(enc, "ep1.mkv"), "out1");
    await writeFile(join(season, "ep2.mkv"), "a");
    await writeFile(join(season, "ep2.mp4"), "b");
    await writeFile(join(enc, "ep2.mkv"), "out2");
    await writeFile(join(enc, "orphan.mkv"), "out3");
    await writeFile(join(enc, "ep3.mkv.part"), "partial");
    await writeFile(join(season, "song.flac"), "src");
    await mkdir(join(root, "Music", "Prestron-Encoded"), { recursive: true });
    await writeFile(join(root, "Music", "track.flac"), "src");
    await writeFile(join(root, "Music", "Prestron-Encoded", "track.opus"), "o");
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("recreates done rows for unambiguous outputs and reports the rest", async () => {
    const store = createSqliteJournalStore(":memory:");
    try {
      const preview = await rebuildJournalFromOutputs(store, root, { dryRun: true });
      expect(preview.batchId).toBeNull();
      expect(preview.rebuilt).toHaveLength(2);
      expect(store.getJobsForRoot(root)).toEqual([]);

      const r = await rebuildJournalFromOutputs(store, root, { now: 42 });
      expect(r.rebuilt.map((x) => x.sourcePath).sort()).toEqual(
        [join(root, "Music", "track.flac"), join(root, "Show", "Season 1", "ep1.mkv")].sort(),
      );
      expect(r.unmatched).toEqual(
        expect.arrayContaining([
          {
            outputPath: join(root, "Show", "Season 1", "Prestron-Encoded", "ep2.mkv"),
            reason: "ambiguous",
          },
          {
            outputPath: join(root, "Show", "Season 1", "Prestron-Encoded", "orphan.mkv"),
            reason: "no-source",
          },
        ]),
      );
      const jobs = store.getJobsForRoot(root);
      expect(jobs).toHaveLength(2);
      const ep1 = jobs.find((j) => j.sourcePath.endsWith("ep1.mkv"));
      expect(ep1).toMatchObject({ state: "done", outputSize: 4, sourceSize: 8, finishedAt: 42 });
      expect(store.getBatch(r.batchId ?? "")?.status).toBe("done");

      const again = await rebuildJournalFromOutputs(store, root);
      expect(again.rebuilt).toEqual([]);
      expect(again.alreadyTracked).toHaveLength(2);
    } finally {
      store.close();
    }
  });
});
