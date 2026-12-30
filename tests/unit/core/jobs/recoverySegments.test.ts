import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, mkdir, writeFile, rm, stat, utimes } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createSqliteJournalStore } from "../../../../src/core/jobs/sqliteJournalStore.js";
import { recoverFolder } from "../../../../src/core/jobs/recovery.js";
import type { JobState, JournalStore } from "../../../../src/core/jobs/journalStore.js";
import { segmentDirFor, segmentFileName } from "../../../../src/core/segments/plan.js";
import { buildSegmentStatus, formatDuration } from "../../../../src/cli/status.js";
import { normalizeOptions, parseStoredOptions } from "../../../../src/cli/batchOptions.js";

let root: string;
let encoded: string;
let store: JournalStore;

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

/** A job in `state` with 3 segments: 0 verified, 1 encoding (temp file on disk), 2 pending. */
async function segmentedJob(state: JobState, attempts = 0) {
  const batch = store.createBatch({
    rootPath: root,
    createdAt: 1,
    status: "active",
    optionsJson: "{}",
  });
  const job = store.createJob({
    batchId: batch.id,
    sourcePath: join(root, `${state}.mkv`),
    sourceSize: 1,
    sourceMtimeMs: 1,
    outputPath: join(encoded, `${state}.mkv`),
    state: "pending",
    planJson: "{}",
    attempts,
  });
  const dir = segmentDirFor(encoded, job.id);
  await mkdir(dir, { recursive: true });
  store.createJobSegments(
    job.id,
    [0, 1, 2].map((i) => ({
      idx: i,
      startSecs: i * 300,
      endSecs: (i + 1) * 300,
      partPath: join(dir, segmentFileName(i)),
      fingerprint: "fp",
    })),
  );
  store.transitionSegmentState(job.id, 0, "pending", "encoding");
  await writeFile(join(dir, segmentFileName(0)), "verified");
  store.transitionSegmentState(job.id, 0, "encoding", "verified", { sizeBytes: 8 });
  store.transitionSegmentState(job.id, 1, "pending", "encoding");
  await writeFile(join(dir, `${segmentFileName(1)}.part`), "half");
  if (state !== "pending") {
    store.transitionJobState(job.id, "pending", state === "done" ? "verifying" : "encoding");
    if (state === "done") {
      await writeFile(join(encoded, "done.mkv"), "out");
      store.transitionJobState(job.id, "verifying", "done", { outputSize: 3 });
    } else if (state !== "encoding") {
      store.transitionJobState(job.id, "encoding", state);
    }
  }
  return { jobId: job.id, dir };
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "prestron-recseg-"));
  encoded = join(root, "Prestron-Encoded");
  await mkdir(encoded, { recursive: true });
  store = createSqliteJournalStore(":memory:");
});

afterEach(async () => {
  store.close();
  await rm(root, { recursive: true, force: true });
});

describe("recovery and segment checkpoints", () => {
  for (const state of ["interrupted", "encoding", "pending"] as const) {
    it(`keeps verified segments of a resumable '${state}' job and resets the active one`, async () => {
      const { jobId, dir } = await segmentedJob(state);
      const report = await recoverFolder(store, root);
      expect(await exists(join(dir, segmentFileName(0)))).toBe(true);
      expect(await exists(join(dir, `${segmentFileName(1)}.part`))).toBe(false);
      expect(store.getJobSegments(jobId).map((s) => s.state)).toEqual([
        "verified",
        "pending",
        "pending",
      ]);
      expect(report.resumableJobs).toEqual([
        { jobId, sourcePath: join(root, `${state}.mkv`), verified: 1, total: 3 },
      ]);
      expect(report.segmentDirsRemoved).toEqual([]);
    });
  }

  for (const state of ["failed", "skipped", "done"] as const) {
    it(`removes the segments of a '${state}' job`, async () => {
      const { jobId, dir } = await segmentedJob(state);
      const report = await recoverFolder(store, root);
      expect(await exists(dir)).toBe(false);
      expect(store.getJobSegments(jobId)).toEqual([]);
      expect(report.segmentDirsRemoved).toEqual([dir]);
    });
  }

  it("removes old segment directories of unknown jobs, keeps young ones", async () => {
    const old = join(encoded, ".prestron-segments", "deadbeef-old");
    const young = join(encoded, ".prestron-segments", "deadbeef-young");
    await mkdir(old, { recursive: true });
    await mkdir(young, { recursive: true });
    await writeFile(join(old, "seg-0000.mkv"), "x");
    const past = new Date(Date.now() - 60 * 60 * 1000);
    await utimes(old, past, past);
    const report = await recoverFolder(store, root, { orphanMinAgeMs: 10 * 60 * 1000 });
    expect(report.segmentDirsRemoved).toEqual([old]);
    expect(await exists(young)).toBe(true);
  });

  it("never removes the segment directory of a job known to the journal under another root", async () => {
    // A nested folder encoded as its own root.
    const nestedRoot = join(root, "Season 1");
    const nestedEncoded = join(nestedRoot, "Prestron-Encoded");
    const batch = store.createBatch({
      rootPath: nestedRoot,
      createdAt: 1,
      status: "active",
      optionsJson: "{}",
    });
    const job = store.createJob({
      batchId: batch.id,
      sourcePath: join(nestedRoot, "e1.mkv"),
      sourceSize: 1,
      sourceMtimeMs: 1,
      outputPath: join(nestedEncoded, "e1.mkv"),
      state: "interrupted",
      planJson: "{}",
      attempts: 0,
    });
    const dir = segmentDirFor(nestedEncoded, job.id);
    await mkdir(dir, { recursive: true });
    const past = new Date(Date.now() - 60 * 60 * 1000);
    await utimes(dir, past, past);
    const report = await recoverFolder(store, root, { orphanMinAgeMs: 0 });
    expect(report.segmentDirsRemoved).toEqual([]);
    expect(await exists(dir)).toBe(true);
  });
});

describe("status: segment progress and ETA", () => {
  it("computes verified count, percent and ETA from verified segment speed", () => {
    const job = {
      id: "j",
      sourcePath: "/r/m.mkv",
      state: "encoding",
      progressPct: 40,
    } as Parameters<typeof buildSegmentStatus>[0];
    const seg = (idx: number, state: "verified" | "encoding" | "pending", wallSecs = 0) => ({
      jobId: "j",
      idx,
      startSecs: idx * 300,
      endSecs: (idx + 1) * 300,
      state,
      partPath: `/x/${String(idx)}`,
      fingerprint: "f",
      ...(wallSecs > 0 ? { startedAt: 1000, updatedAt: 1000 + wallSecs * 1000 } : { updatedAt: 1 }),
    });
    // 2 verified segments of 300 s each took 600 s each -> 0.5x realtime
    const s = buildSegmentStatus(job, [
      seg(0, "verified", 600),
      seg(1, "verified", 600),
      seg(2, "encoding"),
      seg(3, "pending"),
      seg(4, "pending"),
    ]);
    expect(s).toMatchObject({ total: 5, verified: 2, current: 2, percent: 40 });
    // 60 % of 1500 s left = 900 media seconds at 0.5x = 1800 s
    expect(s?.remainingSecs).toBe(900);
    expect(s?.etaSecs).toBe(1800);
    expect(formatDuration(1800)).toBe("30m 00s");
    expect(formatDuration(3725)).toBe("1h 02m");
    expect(formatDuration(9)).toBe("9s");
  });

  it("is null for a job without segments; no ETA without timing data", () => {
    const job = { id: "j", sourcePath: "/r", state: "interrupted" } as Parameters<
      typeof buildSegmentStatus
    >[0];
    expect(buildSegmentStatus(job, [])).toBeNull();
    const s = buildSegmentStatus(job, [
      {
        jobId: "j",
        idx: 0,
        startSecs: 0,
        endSecs: 10,
        state: "pending",
        partPath: "/p",
        fingerprint: "f",
        updatedAt: 1,
      },
    ]);
    expect(s?.etaSecs).toBeNull();
    expect(s?.percent).toBe(0);
  });
});

describe("resumable option persistence", () => {
  it("round-trips through options_json and defaults to auto (null)", () => {
    expect(parseStoredOptions("{}")?.resumable).toBeNull();
    expect(parseStoredOptions('{"resumable":false}')?.resumable).toBe(false);
    expect(parseStoredOptions('{"resumable":"yes"}')?.resumable).toBeNull();
    const stored = normalizeOptions({ resumable: true });
    expect(stored.resumable).toBe(true);
    // explicit flag on resume wins over the stored value; absent keeps it
    expect(normalizeOptions({ resumable: false }, stored).resumable).toBe(false);
    expect(normalizeOptions({}, stored).resumable).toBe(true);
    expect(parseStoredOptions(JSON.stringify(stored))?.resumable).toBe(true);
  });
});
