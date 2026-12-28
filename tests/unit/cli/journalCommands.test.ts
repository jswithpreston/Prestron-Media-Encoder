import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("../../../src/core/probe/index.js", async (orig) => {
  const actual = await orig<typeof import("../../../src/core/probe/index.js")>();
  return {
    ...actual,
    probeFile: vi.fn((p: string) =>
      Promise.resolve({
        path: p,
        sizeBytes: 10,
        durationSecs: 10,
        audio: [],
        subtitles: [],
        chapterCount: 0,
        chapters: [],
        video: { isHdr: false, width: 1, height: 1, codec: "h264" },
      }),
    ),
  };
});
vi.mock("../../../src/core/verify/index.js", async (orig) => ({
  ...(await orig<typeof import("../../../src/core/verify/index.js")>()),
  verifyOutput: vi.fn(),
}));

import { verifyOutput } from "../../../src/core/verify/index.js";
import { createSqliteJournalStore } from "../../../src/core/jobs/sqliteJournalStore.js";
import type { JournalStore, JobState } from "../../../src/core/jobs/journalStore.js";
import { buildStatus, formatStatus } from "../../../src/cli/status.js";
import { inspectResume } from "../../../src/cli/resume.js";
import { verifyFolder } from "../../../src/cli/verify.js";

let root: string;
let store: JournalStore;

function addJob(name: string, state: JobState, extra: { error?: string; output?: string } = {}) {
  const batch =
    store.getActiveBatch(root) ??
    store.createBatch({ rootPath: root, createdAt: 1, status: "active", optionsJson: "{}" });
  const job = store.createJob({
    batchId: batch.id,
    sourcePath: join(root, name),
    sourceSize: 10,
    sourceMtimeMs: 1,
    outputPath: extra.output ?? join(root, "Prestron-Encoded", name),
    state,
    planJson: "{}",
    attempts: 1,
    ...(extra.error ? { error: extra.error } : {}),
  });
  return job;
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "prestron-journal-cmds-"));
  store = createSqliteJournalStore(":memory:");
  vi.mocked(verifyOutput).mockReset();
});
afterEach(async () => {
  store.close();
  await rm(root, { recursive: true, force: true });
});

describe("status", () => {
  it("reports an empty folder", () => {
    const s = buildStatus(store, root);
    expect(s.batch).toBeNull();
    expect(formatStatus(s)).toContain("No batch found");
  });

  it("summarises counts, current file and last error from the journal", () => {
    addJob("a.mkv", "done");
    addJob("b.mkv", "encoding");
    addJob("c.mkv", "failed", { error: "line1\nencoder crashed" });
    addJob("d.mkv", "pending");
    const s = buildStatus(store, root);
    expect(s.counts).toMatchObject({ done: 1, encoding: 1, failed: 1, pending: 1 });
    expect(s.total).toBe(4);
    expect(s.current?.sourcePath).toBe(join(root, "b.mkv"));
    expect(s.lastError?.error).toContain("encoder crashed");
    expect(s.batch?.status).toBe("active");
    const text = formatStatus(s);
    expect(text).toContain("Current: b.mkv");
    expect(text).toContain("encoder crashed");
    expect(text).toContain(`prestron resume ${root}`);
    // JSON-serialisable
    expect(() => JSON.stringify(s)).not.toThrow();
  });
});

describe("resume --dry-run inspection", () => {
  it("lists what would be re-queued and mutates nothing", async () => {
    const stuck = addJob("a.mkv", "encoding");
    const failed = addJob("b.mkv", "failed", { error: "bad" });
    addJob("c.mkv", "done"); // output missing => re-queued
    const doneOutput = join(root, "ok.mkv");
    await writeFile(doneOutput, "x");
    addJob("ok.mkv", "done", { output: doneOutput });

    const before = store.getJobsForRoot(root).map((j) => [j.id, j.state, j.attempts]);
    const info = await inspectResume(store, root);
    const after = store.getJobsForRoot(root).map((j) => [j.id, j.state, j.attempts]);

    expect(after).toEqual(before); // read-only
    expect(store.getJob(stuck.id)?.state).toBe("encoding");
    expect(store.getJob(failed.id)?.state).toBe("failed");
    expect(info.wouldRequeue.map((r) => r.state).sort()).toEqual(["done", "encoding", "failed"]);
    expect(info.upToDate).toBe(1);
    expect(info.batchStatus).toBe("active");
  });
});

describe("verify", () => {
  it("reports missing outputs, passes and failures from journal jobs", async () => {
    await mkdir(join(root, "Prestron-Encoded"), { recursive: true });
    for (const n of ["good.mkv", "bad.mkv"]) {
      await writeFile(join(root, n), "src");
      await writeFile(join(root, "Prestron-Encoded", n), "out");
      addJob(n, "done");
    }
    addJob("gone.mkv", "done"); // no output on disk
    vi.mocked(verifyOutput).mockImplementation((out: string) =>
      Promise.resolve(
        out.endsWith("bad.mkv") ? { ok: false, failedCheck: "duration-mismatch" } : { ok: true },
      ),
    );
    const entries = await verifyFolder(
      store,
      root,
      { ffmpegPath: "ffmpeg", ffprobePath: "ffprobe" },
      {
        run: vi.fn(),
      },
    );
    const byName = Object.fromEntries(entries.map((e) => [e.source.split("/").pop(), e]));
    expect(byName["good.mkv"]?.status).toBe("ok");
    expect(byName["bad.mkv"]).toMatchObject({ status: "failed", failedCheck: "duration-mismatch" });
    expect(byName["gone.mkv"]?.status).toBe("missing-output");
  });

  it("matches un-journaled sources to Prestron-Encoded/<name>.mkv", async () => {
    await mkdir(join(root, "Prestron-Encoded"), { recursive: true });
    await writeFile(join(root, "movie.mp4"), "src");
    await writeFile(join(root, "Prestron-Encoded", "movie.mkv"), "out");
    vi.mocked(verifyOutput).mockResolvedValue({ ok: true });
    const entries = await verifyFolder(
      store,
      root,
      { ffmpegPath: "ffmpeg", ffprobePath: "ffprobe" },
      {
        run: vi.fn(),
      },
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]?.status).toBe("ok");
  });
});
