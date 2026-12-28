import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, mkdir, writeFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("../../../src/core/ffmpeg/runner.js", () => ({ runEncode: vi.fn() }));
vi.mock("../../../src/core/verify/index.js", async (orig) => ({
  ...(await orig<typeof import("../../../src/core/verify/index.js")>()),
  verifyOutput: vi.fn(),
}));
vi.mock("../../../src/core/ffmpeg/argBuilder.js", () => ({
  buildArgs: vi.fn(() => ["ffmpeg-args"]),
}));

import { runEncode } from "../../../src/core/ffmpeg/runner.js";
import { verifyOutput } from "../../../src/core/verify/index.js";
import { createSqliteJournalStore } from "../../../src/core/jobs/sqliteJournalStore.js";
import type { JournalStore } from "../../../src/core/jobs/journalStore.js";
import {
  runBatch,
  openBatchSession,
  checkDiskPerOutputDir,
  type RunFile,
} from "../../../src/cli/batchRunner.js";
import { DEFAULT_OPTIONS } from "../../../src/cli/batchOptions.js";
import { ExitError } from "../../../src/cli/errors.js";
import { acquireInstanceLock } from "../../../src/core/jobs/instanceLock.js";
import { _resetForTesting } from "../../../src/platform/signals.js";
import type { FfmpegCapabilities } from "../../../src/core/ffmpeg/capabilities.js";
import type { EncodePlan } from "../../../src/core/policy/planBuilder.js";
import type { MediaInfo } from "../../../src/core/probe/index.js";

const runEncodeMock = vi.mocked(runEncode);
const verifyMock = vi.mocked(verifyOutput);

let root: string;
let store: JournalStore;
let stateHome: string;

beforeAll(async () => {
  stateHome = await mkdtemp(join(tmpdir(), "prestron-xdg-"));
  process.env["XDG_STATE_HOME"] = stateHome;
  process.env["XDG_DATA_HOME"] = stateHome;
});

function makeFile(name: string, size = 1000): RunFile {
  const outDir = join(root, "Prestron-Encoded");
  const plan = {
    sourceFile: join(root, name),
    outputFile: join(outDir, name),
    partFile: join(outDir, `${name}.part`),
    estimatedOutputDir: outDir,
    profile: { name: "series", codec: "libx265", crf: 22, preset: "medium" },
    videoAction: "encode",
    reasons: [],
    warnings: [],
  } as unknown as EncodePlan;
  const mediaInfo = {
    path: plan.sourceFile,
    sizeBytes: size,
    nonVideoSizeBytes: 0,
    durationSecs: 10,
    audio: [],
    subtitles: [],
    chapterCount: 0,
    chapters: [],
    video: { isHdr: false, width: 1, height: 1, codec: "h264", bpp: 0.1 },
  } as unknown as MediaInfo;
  return { plan, mediaInfo, sourceSizeBytes: size, sourceMtimeMs: 1_700_000_000_000 };
}

function baseOpts(files: RunFile[], controller = new AbortController(), overwrite = false) {
  const batch = store.createBatch({
    rootPath: root,
    createdAt: Date.now(),
    status: "active",
    optionsJson: "{}",
  });
  return {
    store,
    batch,
    files,
    caps: {} as FfmpegCapabilities,
    ffmpegPath: "ffmpeg",
    ffprobePath: "ffprobe",
    overwrite,
    controller,
    runner: { run: vi.fn() },
  };
}

beforeEach(async () => {
  _resetForTesting();
  root = await mkdtemp(join(tmpdir(), "prestron-batch-"));
  store = createSqliteJournalStore(":memory:");
  runEncodeMock.mockReset();
  verifyMock.mockReset();
  verifyMock.mockResolvedValue({ ok: true });
});

afterEach(async () => {
  store.close();
  await rm(root, { recursive: true, force: true });
});

describe("runBatch", () => {
  it("encodes, verifies, promotes and marks the batch done", async () => {
    const f = makeFile("a.mkv");
    runEncodeMock.mockImplementation(async () => {
      await mkdir(f.plan.estimatedOutputDir, { recursive: true });
      await writeFile(f.plan.partFile, "encoded");
      return { ok: true, exitCode: 0, durationMs: 1, outputSizeBytes: 7, ffmpegPid: 1 };
    });
    const o = baseOpts([f]);
    const s = await runBatch(o);
    expect(s.done).toBe(1);
    expect(s.batchStatus).toBe("done");
    expect((await stat(f.plan.outputFile)).size).toBe(7);
    await expect(stat(f.plan.partFile)).rejects.toThrow();
    expect(store.getBatch(o.batch.id)?.status).toBe("done");
    expect(s.doneSourceBytes).toBe(1000);
  });

  it("records failure for a verify throw, continues with the next file, batch is partial", async () => {
    const a = makeFile("a.mkv");
    const b = makeFile("b.mkv");
    runEncodeMock.mockImplementation(async () => {
      await mkdir(a.plan.estimatedOutputDir, { recursive: true });
      const target = runEncodeMock.mock.calls.length === 1 ? a.plan.partFile : b.plan.partFile;
      await writeFile(target, "x");
      return { ok: true, exitCode: 0, durationMs: 1, outputSizeBytes: 1, ffmpegPid: 1 };
    });
    verifyMock.mockRejectedValueOnce(new Error("probe exploded")).mockResolvedValue({ ok: true });
    const o = baseOpts([a, b]);
    const s = await runBatch(o);
    expect(s.results.map((r) => r.status)).toEqual(["failed", "done"]);
    expect(s.results[0]?.error).toContain("probe exploded");
    expect(s.batchStatus).toBe("partial");
    const job = store.findJobBySourcePath(a.plan.sourceFile);
    expect(job?.state).toBe("failed");
    expect(job?.error).toContain("probe exploded");
    // no job is left stuck in a running state
    expect(
      store
        .getJobsForBatch(o.batch.id)
        .some((j) => j.state === "encoding" || j.state === "verifying"),
    ).toBe(false);
  });

  it("marks the job interrupted (not failed) and keeps the batch active when aborted", async () => {
    const a = makeFile("a.mkv");
    const b = makeFile("b.mkv");
    const controller = new AbortController();
    runEncodeMock.mockImplementation(async () => {
      await mkdir(a.plan.estimatedOutputDir, { recursive: true });
      await writeFile(a.plan.partFile, "half");
      controller.abort();
      return {
        ok: false,
        exitCode: 255,
        durationMs: 1,
        outputSizeBytes: 0,
        ffmpegPid: 1,
        error: "killed",
      };
    });
    const o = baseOpts([a, b], controller);
    const s = await runBatch(o);
    expect(s.aborted).toBe(true);
    expect(s.interrupted).toBe(1);
    expect(s.failed).toBe(0);
    expect(s.unprocessed).toBe(1);
    expect(s.batchStatus).toBe("active");
    expect(store.getBatch(o.batch.id)?.status).toBe("active");
    expect(store.findJobBySourcePath(a.plan.sourceFile)?.state).toBe("interrupted");
    await expect(stat(a.plan.partFile)).rejects.toThrow();
  });

  it("unlinks a stale .part before encoding", async () => {
    const f = makeFile("a.mkv");
    await mkdir(f.plan.estimatedOutputDir, { recursive: true });
    await writeFile(f.plan.partFile, "STALE");
    let existedAtEncode = true;
    runEncodeMock.mockImplementation(async () => {
      existedAtEncode = await stat(f.plan.partFile).then(
        () => true,
        () => false,
      );
      await writeFile(f.plan.partFile, "fresh");
      return { ok: true, exitCode: 0, durationMs: 1, outputSizeBytes: 5, ffmpegPid: 1 };
    });
    await runBatch(baseOpts([f]));
    expect(existedAtEncode).toBe(false);
  });

  it("skips an existing output, and counts it as skipped (not done)", async () => {
    const f = makeFile("a.mkv");
    await mkdir(f.plan.estimatedOutputDir, { recursive: true });
    await writeFile(f.plan.outputFile, "already");
    const s = await runBatch(baseOpts([f]));
    expect(s.skipped).toBe(1);
    expect(s.done).toBe(0);
    expect(s.doneSourceBytes).toBe(0);
    expect(runEncodeMock).not.toHaveBeenCalled();
  });

  it("re-encodes (supersedes) when the source size/mtime changed since the stored job", async () => {
    const f = makeFile("a.mkv", 1000);
    await mkdir(f.plan.estimatedOutputDir, { recursive: true });
    await writeFile(f.plan.outputFile, "old-output");
    const o = baseOpts([f]);
    const old = store.createJob({
      batchId: o.batch.id,
      sourcePath: f.plan.sourceFile,
      sourceSize: 5, // differs from 1000
      sourceMtimeMs: f.sourceMtimeMs,
      outputPath: f.plan.outputFile,
      state: "done",
      planJson: "{}",
      attempts: 0,
    });
    runEncodeMock.mockImplementation(async () => {
      await writeFile(f.plan.partFile, "new-output");
      return { ok: true, exitCode: 0, durationMs: 1, outputSizeBytes: 10, ffmpegPid: 1 };
    });
    const s = await runBatch(o);
    expect(s.done).toBe(1);
    expect(runEncodeMock).toHaveBeenCalledTimes(1);
    expect(store.getJob(old.id)?.state).toBe("skipped"); // superseded
    expect(store.findJobBySourcePath(f.plan.sourceFile)?.state).toBe("done");
    expect(store.findJobBySourcePath(f.plan.sourceFile)?.id).not.toBe(old.id);
  });

  it("a failing encode (ffmpeg error) records failed with the error", async () => {
    const f = makeFile("a.mkv");
    runEncodeMock.mockResolvedValue({
      ok: false,
      exitCode: 1,
      durationMs: 1,
      outputSizeBytes: 0,
      ffmpegPid: 1,
      error: "boom",
    });
    const s = await runBatch(baseOpts([f]));
    expect(s.failed).toBe(1);
    expect(s.batchStatus).toBe("partial");
    expect(store.findJobBySourcePath(f.plan.sourceFile)?.error).toBe("boom");
  });
});

describe("verifiable partials", () => {
  it("re-verifies and promotes an intact .part without re-encoding", async () => {
    const f = makeFile("a.mkv");
    await mkdir(f.plan.estimatedOutputDir, { recursive: true });
    await writeFile(f.plan.partFile, "intact");
    const o = baseOpts([f]);
    const job = store.createJob({
      batchId: o.batch.id,
      sourcePath: f.plan.sourceFile,
      sourceSize: f.sourceSizeBytes,
      sourceMtimeMs: f.sourceMtimeMs,
      outputPath: f.plan.outputFile,
      state: "pending",
      planJson: "{}",
      attempts: 1,
    });
    const s = await runBatch({
      ...o,
      verifiablePartials: [{ jobId: job.id, partPath: f.plan.partFile }],
    });
    expect(s.done).toBe(1);
    expect(runEncodeMock).not.toHaveBeenCalled();
    expect((await stat(f.plan.outputFile)).size).toBe(6);
  });
});

describe("openBatchSession lock handling", () => {
  it("takes the lock before recovery and releases it when recovery throws", async () => {
    const failing = {
      ...store,
      getJobsForRoot: () => {
        throw new Error("journal broken");
      },
    } as unknown as JournalStore;
    await expect(
      openBatchSession({ store: failing, rootDir: root, options: DEFAULT_OPTIONS }),
    ).rejects.toThrow("journal broken");
    // lock must be free again
    const again = acquireInstanceLock(root);
    expect(again.held).toBe(true);
    again.release();
  });

  it("reports a held lock as a usage error", async () => {
    const holder = acquireInstanceLock(root);
    expect(holder.held).toBe(true);
    try {
      await expect(
        openBatchSession({ store, rootDir: root, options: DEFAULT_OPTIONS }),
      ).rejects.toBeInstanceOf(ExitError);
    } finally {
      holder.release();
    }
  });

  it("release() is idempotent and frees the lock", async () => {
    const session = await openBatchSession({ store, rootDir: root, options: DEFAULT_OPTIONS });
    expect(session.batch.status).toBe("active");
    session.release();
    session.release();
    const again = acquireInstanceLock(root);
    expect(again.held).toBe(true);
    again.release();
  });
});

describe("checkDiskPerOutputDir", () => {
  it("checks each distinct output directory", async () => {
    const a = makeFile("a.mkv");
    const b = makeFile("b.mkv");
    const other = makeFile("c.mkv");
    other.plan = { ...other.plan, estimatedOutputDir: join(root, "sub", "Prestron-Encoded") };
    const r = await checkDiskPerOutputDir([a, b, other]);
    expect(r.ok).toBe(true);
    expect(r.messages).toHaveLength(2);
  });
});
