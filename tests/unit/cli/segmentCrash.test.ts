/**
 * Crash-injection tests for segment-based checkpointing. ffmpeg, ffprobe and verify are
 * mocked; the journal is a real SQLite file and the segment files are real files.
 *
 * For every transition of a 3-segment encode the run is either aborted (Ctrl-C) or
 * "crashed" (the run is frozen at that point and never cleans up, like kill -9), then a
 * new run (fresh store connection + recovery) resumes. The resumed run must finish, encode
 * only what was not verified yet, and leave no checkpoints behind.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, mkdir, writeFile, rm, stat, readdir, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

vi.mock("../../../src/core/ffmpeg/runner.js", () => ({ runEncode: vi.fn() }));
vi.mock("../../../src/core/verify/index.js", async (orig) => ({
  ...(await orig<typeof import("../../../src/core/verify/index.js")>()),
  verifyOutput: vi.fn(),
}));
vi.mock("../../../src/core/segments/probe.js", () => ({
  probeKeyframeCandidates: vi.fn(),
  probeStartUs: vi.fn(),
  probeSegmentOrigin: vi.fn(),
  verifySegment: vi.fn(),
}));

import { runEncode, type EncodeRunOptions } from "../../../src/core/ffmpeg/runner.js";
import { verifyOutput } from "../../../src/core/verify/index.js";
import {
  probeKeyframeCandidates,
  probeSegmentOrigin,
  probeStartUs,
  verifySegment,
} from "../../../src/core/segments/probe.js";
import { createSqliteJournalStore } from "../../../src/core/jobs/sqliteJournalStore.js";
import type { JournalStore, Batch } from "../../../src/core/jobs/journalStore.js";
import { recoverFolder } from "../../../src/core/jobs/recovery.js";
import { runBatch, type RunFile } from "../../../src/cli/batchRunner.js";
import { buildStatus, formatStatus } from "../../../src/cli/status.js";
import { inspectResume } from "../../../src/cli/resume.js";
import { _resetForTesting } from "../../../src/platform/signals.js";
import type { FfmpegCapabilities } from "../../../src/core/ffmpeg/capabilities.js";
import type { EncodePlan } from "../../../src/core/policy/planBuilder.js";
import type { MediaInfo } from "../../../src/core/probe/index.js";

const runEncodeMock = vi.mocked(runEncode);
const verifyMock = vi.mocked(verifyOutput);
const keyframesMock = vi.mocked(probeKeyframeCandidates);
const startMock = vi.mocked(probeStartUs);
const originMock = vi.mocked(probeSegmentOrigin);
const segCheckMock = vi.mocked(verifySegment);

const S = 1_000_000;
const DURATION = 1000; // s -> segments [0,300) [300,600) [600,1000)
const SEGMENT_SECS = 300;

let root: string;
let dbPath: string;
let stores: JournalStore[] = [];

function open(): JournalStore {
  const s = createSqliteJournalStore(dbPath);
  stores.push(s);
  return s;
}

beforeAll(async () => {
  const xdg = await mkdtemp(join(tmpdir(), "prestron-xdg-"));
  process.env["XDG_STATE_HOME"] = xdg;
  process.env["XDG_DATA_HOME"] = xdg;
});

function makeFile(durationSecs = DURATION): RunFile {
  const outDir = join(root, "Prestron-Encoded");
  const plan = {
    sourceFile: join(root, "Movie.mkv"),
    outputFile: join(outDir, "Movie.mkv"),
    partFile: join(outDir, "Movie.mkv.part"),
    estimatedOutputDir: outDir,
    profile: {
      name: "movie",
      codec: "libx265",
      crf: 20,
      preset: "slow",
      pixFmt: "yuv420p10le",
    },
    fpsModeFlag: "-fps_mode",
    fpsModeValue: "passthrough",
    videoAction: "encode",
    mediaClass: "video",
    brandingEnabled: false,
    reasons: [],
    warnings: [],
  } as unknown as EncodePlan;
  const mediaInfo = {
    path: plan.sourceFile,
    sizeBytes: 5000,
    nonVideoSizeBytes: 0,
    durationSecs,
    audio: [],
    subtitles: [],
    chapterCount: 0,
    chapters: [],
    videoStreamIndex: 0,
    video: { isHdr: false, width: 1, height: 1, codec: "h264", bpp: 0.1 },
  } as unknown as MediaInfo;
  return { plan, mediaInfo, sourceSizeBytes: 5000, sourceMtimeMs: 1_700_000_000_000 };
}

interface Calls {
  segments: number[];
  mux: number;
  whole: number;
}

/** runEncode fake: writes the output file; records segment index / mux / whole-file. */
function installEncoder(calls: Calls, opts: { failSegment?: number } = {}): void {
  runEncodeMock.mockImplementation(async (args: string[], o?: EncodeRunOptions) => {
    const out = args[args.length - 1] ?? "";
    if (o?.signal?.aborted) {
      return {
        ok: false,
        exitCode: 130,
        durationMs: 0,
        outputSizeBytes: 0,
        ffmpegPid: 0,
        aborted: true,
      };
    }
    const m = /seg-(\d{4})\.mkv\.part$/.exec(out);
    if (m) {
      const idx = Number(m[1]);
      calls.segments.push(idx);
      if (opts.failSegment === idx) {
        return {
          ok: false,
          exitCode: 1,
          durationMs: 1,
          outputSizeBytes: 0,
          ffmpegPid: 0,
          error: "boom",
        };
      }
    } else if (args.includes("concat")) {
      calls.mux++;
    } else {
      calls.whole++;
    }
    await mkdir(dirname(out), { recursive: true });
    await writeFile(out, `data:${out}`);
    o?.onProgress?.({ outTimeSecs: 1, fps: 1, speed: 1, totalSizeBytes: 1, percentDone: 50 });
    return { ok: true, exitCode: 0, durationMs: 1, outputSizeBytes: 1, ffmpegPid: 0 };
  });
}

function newBatch(store: JournalStore): Batch {
  return store.createBatch({
    rootPath: root,
    createdAt: Date.now(),
    status: "active",
    optionsJson: "{}",
  });
}

function runOpts(
  store: JournalStore,
  batch: Batch,
  files: RunFile[],
  extra: Partial<Parameters<typeof runBatch>[0]> = {},
): Parameters<typeof runBatch>[0] {
  return {
    store,
    batch,
    files,
    caps: {} as FfmpegCapabilities,
    ffmpegPath: "ffmpeg",
    ffprobePath: "ffprobe",
    overwrite: false,
    controller: new AbortController(),
    runner: { run: vi.fn() },
    resumable: true,
    segmentSecs: SEGMENT_SECS,
    ...extra,
  };
}

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

async function segDirsLeft(): Promise<string[]> {
  try {
    return await readdir(join(root, "Prestron-Encoded", ".prestron-segments"));
  } catch {
    return [];
  }
}

/** Resume in a "new process": fresh connection, recovery, run to completion. */
async function resume(files: RunFile[], calls: Calls) {
  _resetForTesting();
  installEncoder(calls);
  const store = open();
  const recovery = await recoverFolder(store, root, { keepVerifiableParts: true });
  const batch = store.getActiveBatch(root) ?? newBatch(store);
  const summary = await runBatch(
    runOpts(store, batch, files, { verifiablePartials: recovery.verifiablePartials }),
  );
  return { store, recovery, summary };
}

beforeEach(async () => {
  _resetForTesting();
  root = await mkdtemp(join(tmpdir(), "prestron-segcrash-"));
  dbPath = join(root, "..", `${root.split("/").pop() ?? "x"}.db`);
  stores = [];
  runEncodeMock.mockReset();
  verifyMock.mockReset();
  verifyMock.mockResolvedValue({ ok: true });
  keyframesMock.mockReset();
  keyframesMock.mockResolvedValue([2 * S, 299 * S, 301 * S, 598 * S, 604 * S]);
  startMock.mockReset();
  startMock.mockResolvedValue(0);
  originMock.mockReset();
  originMock.mockResolvedValue({ videoStartUs: 0, firstOutUs: 0 });
  segCheckMock.mockReset();
  segCheckMock.mockImplementation(async (_r, _b, file) => ({
    ok: true,
    sizeBytes: (await stat(file)).size,
  }));
});

afterEach(async () => {
  for (const s of stores) {
    try {
      s.close();
    } catch {
      /* already closed */
    }
  }
  await rm(root, { recursive: true, force: true });
  await rm(dbPath, { force: true });
  await rm(`${dbPath}-wal`, { force: true });
  await rm(`${dbPath}-shm`, { force: true });
});

const TRANSITIONS = [
  "segment:0:start",
  "segment:0:encoded",
  "segment:0:verified",
  "segment:1:start",
  "segment:1:encoded",
  "segment:1:verified",
  "segment:2:start",
  "segment:2:encoded",
  "segment:2:verified",
  "mux:start",
  "mux:done",
  "verify:done",
  "promote:done",
] as const;

/** Segment encodes the resumed run must perform after stopping at `point`. */
function expectedResumeWork(point: string): { segments: number[]; mux: number } {
  const m = /^segment:(\d):(start|encoded|verified)$/.exec(point);
  if (m) {
    const k = Number(m[1]);
    const first = m[2] === "verified" ? k + 1 : k;
    return { segments: [0, 1, 2].filter((i) => i >= first), mux: 1 };
  }
  if (point.startsWith("mux:")) return { segments: [], mux: 1 };
  return { segments: [], mux: 0 }; // verify:done / promote:done: nothing to re-encode
}

describe("a clean segmented run", () => {
  it("passes every transition in order, then removes the checkpoints", async () => {
    const calls: Calls = { segments: [], mux: 0, whole: 0 };
    installEncoder(calls);
    const store = open();
    const points: string[] = [];
    const s = await runBatch(
      runOpts(store, newBatch(store), [makeFile()], {
        checkpointHook: (p) => {
          points.push(p);
        },
      }),
    );
    expect(s.results[0]?.status).toBe("done");
    expect(points).toEqual(TRANSITIONS);
    expect(calls).toEqual({ segments: [0, 1, 2], mux: 1, whole: 0 });
    expect(await exists(join(root, "Prestron-Encoded", ".prestron-segments"))).toBe(false);
    const job = store.findJobBySourcePath(join(root, "Movie.mkv"));
    expect(store.getJobSegments(job?.id ?? "")).toEqual([]);
    expect(await exists(join(root, "Prestron-Encoded", "Movie.mkv"))).toBe(true);
  });
});

describe("crash (kill -9) at every transition, then resume", () => {
  for (const point of TRANSITIONS) {
    it(`crash at ${point}`, async () => {
      const files = [makeFile()];
      const first: Calls = { segments: [], mux: 0, whole: 0 };
      installEncoder(first);
      const storeA = open();
      const never = new Promise<void>(() => undefined);
      let reached!: () => void;
      const reachedP = new Promise<void>((res) => {
        reached = res;
      });
      void runBatch(
        runOpts(storeA, newBatch(storeA), files, {
          checkpointHook: (p) => {
            if (p !== point) return;
            reached();
            return never; // freeze: no cleanup, no state change, like kill -9
          },
        }),
      );
      await reachedP;

      const second: Calls = { segments: [], mux: 0, whole: 0 };
      const { store, summary } = await resume(files, second);
      const want = expectedResumeWork(point);
      expect(second.segments).toEqual(want.segments);
      expect(second.mux).toBe(want.mux);
      expect(second.whole).toBe(0);
      // At most one segment of work is lost.
      const lost = second.segments.filter((i) => first.segments.includes(i));
      expect(lost.length).toBeLessThanOrEqual(1);

      expect(["done", "skipped"]).toContain(summary.results[0]?.status);
      const job = store.findJobBySourcePath(join(root, "Movie.mkv"));
      expect(job?.state).toBe("done");
      expect(await exists(join(root, "Prestron-Encoded", "Movie.mkv"))).toBe(true);
      expect(await exists(join(root, "Prestron-Encoded", "Movie.mkv.part"))).toBe(false);
      expect(store.getJobSegments(job?.id ?? "")).toEqual([]);
      expect(await segDirsLeft()).toEqual([]);
    });
  }
});

describe("abort (Ctrl-C) at every segment/mux transition, then resume", () => {
  for (const point of TRANSITIONS.slice(0, 10)) {
    it(`abort at ${point}`, async () => {
      const files = [makeFile()];
      installEncoder({ segments: [], mux: 0, whole: 0 });
      const storeA = open();
      const controller = new AbortController();
      const s1 = await runBatch(
        runOpts(storeA, newBatch(storeA), files, {
          controller,
          checkpointHook: (p) => {
            if (p === point) controller.abort();
          },
        }),
      );
      const job = storeA.findJobBySourcePath(join(root, "Movie.mkv"));
      const keptVerified = storeA
        .getJobSegments(job?.id ?? "")
        .filter((s) => s.state === "verified").length;
      // after mux:start everything is verified; otherwise the next segment is pending
      if (point === "mux:start") {
        expect(s1.results[0]?.status).toBe("interrupted");
        expect(keptVerified).toBe(3);
      } else if (point.endsWith(":start")) {
        expect(s1.results[0]?.status).toBe("interrupted");
      }
      if (s1.results[0]?.status === "interrupted") {
        expect(job?.state).toBe("interrupted");
        expect(storeA.getJobSegments(job?.id ?? "").every((s) => s.state !== "encoding")).toBe(
          true,
        );
        // the status command reports the checkpoint
        expect(formatStatus(buildStatus(storeA, root))).toMatch(
          new RegExp(`Segments: ${String(keptVerified)}/3 verified`),
        );
      }

      const second: Calls = { segments: [], mux: 0, whole: 0 };
      const { store, summary } = await resume(files, second);
      expect(second.segments.length).toBe(3 - keptVerified);
      expect(summary.results[0]?.status).toBe("done");
      expect(store.getJobSegments(job?.id ?? "")).toEqual([]);
      expect(await segDirsLeft()).toEqual([]);
    });
  }
});

describe("resume edge cases", () => {
  async function interruptAfter(point: string, files = [makeFile()]) {
    installEncoder({ segments: [], mux: 0, whole: 0 });
    const store = open();
    const controller = new AbortController();
    await runBatch(
      runOpts(store, newBatch(store), files, {
        controller,
        checkpointHook: (p) => {
          if (p === point) controller.abort();
        },
      }),
    );
    const job = store.findJobBySourcePath(join(root, "Movie.mkv"));
    return { store, jobId: job?.id ?? "" };
  }

  it("resume --dry-run reports the checkpoint", async () => {
    const { store } = await interruptAfter("segment:2:start");
    const info = await inspectResume(store, root);
    expect(info.wouldRequeue[0]?.reason).toMatch(/resumes mid-file: 2\/3 segments verified/);
  });

  it("re-encodes a verified segment whose file disappeared", async () => {
    const { store, jobId } = await interruptAfter("segment:2:start");
    const seg0 = store.getJobSegments(jobId)[0];
    await unlink(seg0?.partPath ?? "");
    const calls: Calls = { segments: [], mux: 0, whole: 0 };
    const { summary } = await resume([makeFile()], calls);
    expect(calls.segments).toEqual([0, 2]);
    expect(summary.results[0]?.status).toBe("done");
  });

  it("discards segments made with different settings (fingerprint)", async () => {
    await interruptAfter("segment:2:start");
    const changed = makeFile();
    changed.plan.profile = { ...changed.plan.profile, crf: 24 };
    const calls: Calls = { segments: [], mux: 0, whole: 0 };
    const { summary } = await resume([changed], calls);
    expect(calls.segments).toEqual([0, 1, 2]);
    expect(summary.results[0]?.status).toBe("done");
  });

  it("a changed source supersedes the job and deletes its segments", async () => {
    const { jobId } = await interruptAfter("segment:2:start");
    const changed = makeFile();
    changed.sourceSizeBytes = 6000;
    const calls: Calls = { segments: [], mux: 0, whole: 0 };
    const { store } = await resume([changed], calls);
    expect(store.getJob(jobId)?.state).toBe("skipped");
    expect(store.getJobSegments(jobId)).toEqual([]);
    expect(calls.segments).toEqual([0, 1, 2]);
    expect(await segDirsLeft()).toEqual([]);
  });

  it("a failed segment fails the job and removes its checkpoints", async () => {
    const calls: Calls = { segments: [], mux: 0, whole: 0 };
    installEncoder(calls, { failSegment: 1 });
    const store = open();
    const s = await runBatch(runOpts(store, newBatch(store), [makeFile()]));
    expect(s.results[0]?.status).toBe("failed");
    expect(s.results[0]?.error).toMatch(/Segment 1 encode failed: boom/);
    const job = store.findJobBySourcePath(join(root, "Movie.mkv"));
    expect(store.getJobSegments(job?.id ?? "")).toEqual([]);
    expect(await segDirsLeft()).toEqual([]);
  });

  it("a failed segment check fails the job", async () => {
    installEncoder({ segments: [], mux: 0, whole: 0 });
    segCheckMock.mockResolvedValueOnce({ ok: false, reason: "segment-duration-mismatch" });
    const store = open();
    const s = await runBatch(runOpts(store, newBatch(store), [makeFile()]));
    expect(s.results[0]?.error).toMatch(/segment-duration-mismatch/);
    expect(await segDirsLeft()).toEqual([]);
  });

  it("an abort during final verify is an interruption, segments are kept", async () => {
    installEncoder({ segments: [], mux: 0, whole: 0 });
    const store = open();
    const controller = new AbortController();
    verifyMock.mockImplementationOnce(() => {
      controller.abort();
      return Promise.resolve({ ok: false, failedCheck: "decode-test-failed" });
    });
    const s = await runBatch(runOpts(store, newBatch(store), [makeFile()], { controller }));
    expect(s.results[0]?.status).toBe("interrupted");
    const job = store.findJobBySourcePath(join(root, "Movie.mkv"));
    expect(store.getJobSegments(job?.id ?? "").every((g) => g.state === "verified")).toBe(true);
  });

  it("falls back to a whole-file encode when the keyframe scan fails", async () => {
    keyframesMock.mockRejectedValueOnce(new Error("no index"));
    const calls: Calls = { segments: [], mux: 0, whole: 0 };
    installEncoder(calls);
    const store = open();
    const s = await runBatch(runOpts(store, newBatch(store), [makeFile()]));
    expect(s.results[0]?.status).toBe("done");
    expect(calls).toEqual({ segments: [], mux: 0, whole: 1 });
    expect(s.results[0]?.warnings?.join(" ")).toMatch(/not resumable.*keyframe scan failed/);
  });

  it("falls back to a whole-file encode when the video start probe fails", async () => {
    originMock.mockRejectedValueOnce(new Error("no packets"));
    const calls: Calls = { segments: [], mux: 0, whole: 0 };
    installEncoder(calls);
    const store = open();
    const s = await runBatch(runOpts(store, newBatch(store), [makeFile()]));
    expect(s.results[0]?.status).toBe("done");
    expect(calls).toEqual({ segments: [], mux: 0, whole: 1 });
    expect(s.results[0]?.warnings?.join(" ")).toMatch(/not resumable.*video start time probe/);
    const job = store.findJobBySourcePath(join(root, "Movie.mkv"));
    expect(store.getJobSegments(job?.id ?? "")).toEqual([]);
  });

  it("falls back to a whole-file encode (segments removed) when a cut is not frame-exact", async () => {
    const calls: Calls = { segments: [], mux: 0, whole: 0 };
    installEncoder(calls);
    segCheckMock.mockImplementationOnce(async (_r, _b, file) => ({
      ok: true,
      sizeBytes: (await stat(file)).size,
    }));
    segCheckMock.mockResolvedValueOnce({
      ok: false,
      reason: "segment-boundary-overlap",
      timing: true,
    });
    const store = open();
    const s = await runBatch(runOpts(store, newBatch(store), [makeFile()]));
    expect(s.results[0]?.status, s.results[0]?.error).toBe("done");
    expect(calls).toEqual({ segments: [0, 1], mux: 0, whole: 1 });
    expect(s.results[0]?.warnings?.join(" ")).toMatch(
      /not resumable.*segment 1 was not cut frame-exactly.*segment-boundary-overlap/,
    );
    const job = store.findJobBySourcePath(join(root, "Movie.mkv"));
    expect(store.getJobSegments(job?.id ?? "")).toEqual([]);
    await expect(
      stat(join(root, "Prestron-Encoded", ".prestron-segments", job?.id ?? "")),
    ).rejects.toThrow();
  });

  it("passes segment 0 a -t measured from its first frame and exact span checks", async () => {
    // Video starts 23 ms after the container start but lands at 0 on segment 0's timeline.
    originMock.mockResolvedValue({ videoStartUs: 23_000, firstOutUs: 0 });
    const calls: Calls = { segments: [], mux: 0, whole: 0 };
    installEncoder(calls);
    const store = open();
    const s = await runBatch(runOpts(store, newBatch(store), [makeFile()]));
    expect(s.results[0]?.status, s.results[0]?.error).toBe("done");
    const segArgs = (name: string): string[] =>
      runEncodeMock.mock.calls.map((c) => c[0]).find((a) => (a.at(-1) ?? "").includes(name)) ?? [];
    const seg0 = segArgs("seg-0000");
    const seg1 = segArgs("seg-0001");
    expect(seg0[seg0.indexOf("-t") + 1]).toBe("298.976000"); // 299 - 0.023 - 0.001
    expect(seg1[seg1.indexOf("-t") + 1]).toBe("299.000000");
    expect(segCheckMock.mock.calls[0]?.[4]).toEqual({ firstUs: 0, maxLenUs: 298_977_000 });
    expect(segCheckMock.mock.calls[1]?.[4]).toEqual({ firstUs: 0, maxLenUs: 299 * S });
    expect(segCheckMock.mock.calls[2]?.[4]).toEqual({ firstUs: 0 });
  });

  it("keeps whole-file behaviour when not resumable (explicit off, or auto on short video)", async () => {
    const calls: Calls = { segments: [], mux: 0, whole: 0 };
    installEncoder(calls);
    const store = open();
    await runBatch(runOpts(store, newBatch(store), [makeFile()], { resumable: false }));
    expect(calls).toEqual({ segments: [], mux: 0, whole: 1 });
    await rm(join(root, "Prestron-Encoded"), { recursive: true, force: true });
    await runBatch(
      runOpts(store, newBatch(store), [makeFile()], { resumable: null, overwrite: true }),
    );
    expect(calls).toEqual({ segments: [], mux: 0, whole: 2 });
    expect(keyframesMock).not.toHaveBeenCalled();
  });
});
