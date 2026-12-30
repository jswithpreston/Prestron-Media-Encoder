import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, readdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  createSqliteJournalStore,
  LATEST_SCHEMA_VERSION,
} from "../../../../src/core/jobs/sqliteJournalStore.js";
import {
  SegmentStateError,
  type JournalStore,
  type NewJobSegment,
} from "../../../../src/core/jobs/journalStore.js";

const require = createRequire(import.meta.url);

function makeJob(store: JournalStore): string {
  const batch = store.createBatch({
    rootPath: "/r",
    createdAt: 1,
    status: "active",
    optionsJson: "{}",
  });
  return store.createJob({
    batchId: batch.id,
    sourcePath: "/r/a.mkv",
    sourceSize: 1,
    sourceMtimeMs: 1,
    outputPath: "/r/Prestron-Encoded/a.mkv",
    state: "pending",
    planJson: "{}",
    attempts: 0,
  }).id;
}

const segs = (n: number): NewJobSegment[] =>
  Array.from({ length: n }, (_, i) => ({
    idx: i,
    startSecs: i * 300,
    endSecs: (i + 1) * 300,
    partPath: `/r/Prestron-Encoded/.prestron-segments/j/seg-${String(i).padStart(4, "0")}.mkv`,
    fingerprint: "fp",
  }));

describe("job_segments store", () => {
  let store: JournalStore;
  let jobId: string;

  beforeEach(() => {
    store = createSqliteJournalStore(":memory:");
    jobId = makeJob(store);
  });
  afterEach(() => {
    store.close();
  });

  it("is at schema version 3 or later", () => {
    expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(3);
    expect(store.pragma("user_version")).toBe(LATEST_SCHEMA_VERSION);
  });

  it("creates a plan of pending segments ordered by idx", () => {
    const rows = store.createJobSegments(jobId, segs(3).reverse());
    expect(rows.map((r) => r.idx)).toEqual([0, 1, 2]);
    expect(rows.every((r) => r.state === "pending")).toBe(true);
    expect(rows[1]?.startSecs).toBe(300);
    expect(rows[1]?.endSecs).toBe(600);
    expect(rows[0]?.fingerprint).toBe("fp");
    expect(rows[0]?.sizeBytes).toBeUndefined();
  });

  it("refuses to overwrite an existing plan", () => {
    store.createJobSegments(jobId, segs(2));
    expect(() => store.createJobSegments(jobId, segs(4))).toThrow(/already has a segment plan/);
    expect(store.getJobSegments(jobId)).toHaveLength(2);
  });

  it("rolls back a partial insert (duplicate idx)", () => {
    const dup = [...segs(2), ...segs(1)];
    expect(() => store.createJobSegments(jobId, dup)).toThrow();
    expect(store.getJobSegments(jobId)).toHaveLength(0);
  });

  it("rejects segments for an unknown job (foreign key)", () => {
    expect(() => store.createJobSegments("nope", segs(1))).toThrow();
  });

  it("transitions with state guards and records size and start time", () => {
    store.createJobSegments(jobId, segs(2));
    store.transitionSegmentState(jobId, 0, "pending", "encoding");
    const enc = store.getJobSegments(jobId)[0];
    expect(enc?.state).toBe("encoding");
    expect(enc?.startedAt).toBeTypeOf("number");
    store.transitionSegmentState(jobId, 0, "encoding", "verified", { sizeBytes: 1234 });
    expect(store.getJobSegments(jobId)[0]).toMatchObject({ state: "verified", sizeBytes: 1234 });

    expect(() => store.transitionSegmentState(jobId, 0, "encoding", "verified")).toThrow(
      SegmentStateError,
    );
    expect(() => store.transitionSegmentState(jobId, 9, "pending", "encoding")).toThrow(/missing/);
    // unchanged after a rejected transition
    expect(store.getJobSegments(jobId)[0]?.state).toBe("verified");
  });

  it("clears the size when a segment goes back to pending", () => {
    store.createJobSegments(jobId, segs(1));
    store.transitionSegmentState(jobId, 0, "pending", "encoding");
    store.transitionSegmentState(jobId, 0, "encoding", "verified", { sizeBytes: 5 });
    store.transitionSegmentState(jobId, 0, "verified", "pending");
    expect(store.getJobSegments(jobId)[0]?.sizeBytes).toBeUndefined();
  });

  it("resetActiveSegments resets encoding/failed only", () => {
    store.createJobSegments(jobId, segs(3));
    store.transitionSegmentState(jobId, 0, "pending", "encoding");
    store.transitionSegmentState(jobId, 0, "encoding", "verified", { sizeBytes: 1 });
    store.transitionSegmentState(jobId, 1, "pending", "encoding");
    store.transitionSegmentState(jobId, 2, "pending", "failed");
    expect(store.resetActiveSegments(jobId)).toBe(2);
    expect(store.getJobSegments(jobId).map((s) => s.state)).toEqual([
      "verified",
      "pending",
      "pending",
    ]);
  });

  it("deleteJobSegments drops the plan", () => {
    store.createJobSegments(jobId, segs(3));
    expect(store.deleteJobSegments(jobId)).toBe(3);
    expect(store.getJobSegments(jobId)).toEqual([]);
    // a new plan may be created afterwards
    expect(store.createJobSegments(jobId, segs(1))).toHaveLength(1);
  });
});

describe("migration 3", () => {
  it("upgrades a v2 journal, keeps its rows and writes a .bak-v2 backup", async () => {
    const dir = await mkdtemp(join(tmpdir(), "prestron-mig3-"));
    const path = join(dir, "j.db");
    try {
      const { DatabaseSync } = require("node:sqlite") as {
        DatabaseSync: new (p: string) => { exec: (s: string) => void; close: () => void };
      };
      const raw = new DatabaseSync(path);
      raw.exec(`
        CREATE TABLE batches (id TEXT PRIMARY KEY, root_path TEXT NOT NULL, created_at INTEGER NOT NULL,
          finished_at INTEGER, status TEXT NOT NULL, options_json TEXT NOT NULL);
        CREATE TABLE jobs (id TEXT PRIMARY KEY, batch_id TEXT NOT NULL REFERENCES batches(id),
          source_path TEXT NOT NULL, source_size INTEGER NOT NULL, source_mtime_ms INTEGER NOT NULL,
          output_path TEXT NOT NULL, state TEXT NOT NULL, plan_json TEXT NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0, error TEXT, started_at INTEGER, finished_at INTEGER,
          output_size INTEGER, ffmpeg_pid INTEGER, progress_pct REAL, last_progress_at INTEGER,
          ffmpeg_pid_start TEXT);
        CREATE TABLE probe_cache (path TEXT PRIMARY KEY, size INTEGER NOT NULL, mtime_ms INTEGER NOT NULL,
          probe_json TEXT NOT NULL, probed_at INTEGER NOT NULL);
        INSERT INTO batches VALUES ('b','/r',1,NULL,'active','{}');
        INSERT INTO jobs (id,batch_id,source_path,source_size,source_mtime_ms,output_path,state,plan_json)
          VALUES ('j','b','/r/a',1,1,'/r/o','interrupted','{}');
        PRAGMA user_version=2;
      `);
      raw.close();

      const s = createSqliteJournalStore(path);
      expect(s.pragma("user_version")).toBe(LATEST_SCHEMA_VERSION);
      expect(s.getJob("j")?.state).toBe("interrupted");
      expect(s.createJobSegments("j", segs(2))).toHaveLength(2);
      s.close();
      expect(await readdir(dir)).toContain("j.db.bak-v2");

      const again = createSqliteJournalStore(path);
      expect(again.getJobSegments("j")).toHaveLength(2);
      again.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
