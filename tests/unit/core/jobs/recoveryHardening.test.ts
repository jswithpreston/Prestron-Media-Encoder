import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdir, writeFile, rm, stat, utimes, mkdtemp } from "node:fs/promises";
import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createSqliteJournalStore } from "../../../../src/core/jobs/sqliteJournalStore.js";
import { recoverFolder, terminatePid } from "../../../../src/core/jobs/recovery.js";
import {
  verifyFfmpegIdentity,
  procIdentitySupported,
} from "../../../../src/core/jobs/processIdentity.js";
import type { JournalStore, Job } from "../../../../src/core/jobs/journalStore.js";

const linux = procIdentitySupported();

describe("recoverFolder hardening", () => {
  let root: string;
  let encoded: string;
  let store: JournalStore;
  const children: ChildProcess[] = [];

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "prestron-rec-h-"));
    encoded = join(root, "Prestron-Encoded");
    await mkdir(encoded, { recursive: true });
    store = createSqliteJournalStore(":memory:");
  });

  afterEach(async () => {
    for (const c of children.splice(0)) c.kill("SIGKILL");
    store.close();
    await rm(root, { recursive: true, force: true });
  });

  function makeJob(name: string, attempts = 0): Job {
    const batch =
      store.getActiveBatch(root) ??
      store.createBatch({
        rootPath: root,
        createdAt: Date.now(),
        status: "active",
        optionsJson: "{}",
      });
    return store.createJob({
      batchId: batch.id,
      sourcePath: join(root, name),
      sourceSize: 1000,
      sourceMtimeMs: 1,
      outputPath: join(encoded, name),
      state: "pending",
      planJson: "{}",
      attempts,
    });
  }

  function spawnWithArg(arg: string): ChildProcess {
    const c = spawn(process.execPath, ["-e", "setTimeout(()=>{},60000)", arg], { stdio: "ignore" });
    children.push(c);
    return c;
  }

  const pidOf = (c: ChildProcess): number => c.pid ?? -1;
  const waitStart = (): Promise<void> => new Promise((r) => setTimeout(r, 150));

  it("never signals processes that are not in the journal", async () => {
    const stranger = spawnWithArg("ffmpeg-unrelated");
    await waitStart();
    await recoverFolder(store, root);
    expect(stranger.exitCode).toBeNull();
    expect(stranger.signalCode).toBeNull();
  });

  it.runIf(linux)("terminates a journal PID whose cmdline contains the .part path", async () => {
    const job = makeJob("a.mkv");
    const part = `${job.outputPath}.part`;
    await writeFile(part, "x");
    const child = spawnWithArg(part);
    await waitStart();
    store.transitionJobState(job.id, "pending", "encoding");
    store.transitionJobState(job.id, "encoding", "encoding", { ffmpegPid: pidOf(child) });

    const report = await recoverFolder(store, root);
    expect(report.orphanedFfmpegPidsTerminated).toContain(child.pid);
    await new Promise((r) => setTimeout(r, 200));
    expect(child.signalCode).not.toBeNull();
    const after = store.getJob(job.id);
    expect(after?.state).toBe("pending");
    expect(after?.ffmpegPid).toBeUndefined();
  });

  it.runIf(linux)(
    "terminates a segment-encode PID whose cmdline points into the job's segment dir",
    async () => {
      const job = makeJob("seg.mkv");
      const segDir = join(encoded, ".prestron-segments", job.id);
      await mkdir(segDir, { recursive: true });
      store.createJobSegments(job.id, [
        {
          idx: 0,
          startSecs: 0,
          endSecs: 300,
          partPath: join(segDir, "seg-0000.mkv"),
          fingerprint: "f",
        },
      ]);
      store.transitionSegmentState(job.id, 0, "pending", "encoding");
      const tmp = join(segDir, "seg-0000.mkv.part");
      await writeFile(tmp, "x");
      const child = spawnWithArg(tmp);
      await waitStart();
      store.transitionJobState(job.id, "pending", "encoding");
      store.transitionJobState(job.id, "encoding", "encoding", { ffmpegPid: pidOf(child) });

      const report = await recoverFolder(store, root);
      expect(report.orphanedFfmpegPidsTerminated).toContain(child.pid);
      expect(report.resumableJobs.map((r) => r.jobId)).toEqual([job.id]);
      await expect(stat(tmp)).rejects.toThrow();
      expect(store.getJobSegments(job.id)[0]?.state).toBe("pending");
    },
  );

  it.runIf(linux)("does not signal a journal PID that belongs to another process", async () => {
    const job = makeJob("b.mkv");
    const child = spawnWithArg("something-else");
    await waitStart();
    store.transitionJobState(job.id, "pending", "encoding");
    store.transitionJobState(job.id, "encoding", "encoding", { ffmpegPid: pidOf(child) });

    const report = await recoverFolder(store, root);
    expect(report.orphanedFfmpegPidsTerminated).not.toContain(child.pid);
    expect(report.pidsSkipped.map((s) => s.pid)).toContain(child.pid);
    expect(child.exitCode).toBeNull();
    expect(child.signalCode).toBeNull();
    expect(store.getJob(job.id)?.state).toBe("pending");
    expect(store.getJob(job.id)?.ffmpegPid).toBeUndefined();
  });

  it.runIf(linux)("identity check rejects a mismatching recorded start time", async () => {
    const child = spawnWithArg("/x/y.part");
    await waitStart();
    const pid = pidOf(child);
    expect(verifyFfmpegIdentity(pid, "/x/y.part")).toBe("match");
    expect(verifyFfmpegIdentity(pid, "/x/y.part", "1")).toBe("mismatch");
    expect(verifyFfmpegIdentity(pid, "/other.part")).toBe("mismatch");
  });

  it("refuses to signal pid 0, 1 and negatives", async () => {
    expect(await terminatePid(0)).toBe("survived");
    expect(await terminatePid(1)).toBe("survived");
    expect(await terminatePid(-5)).toBe("survived");
    expect(verifyFfmpegIdentity(1, "/a.part")).toBe("mismatch");
  });

  it("clears ffmpeg_pid when leaving encoding and ignores pids on done jobs", () => {
    const job = makeJob("c.mkv");
    store.transitionJobState(job.id, "pending", "encoding");
    store.transitionJobState(job.id, "encoding", "encoding", { ffmpegPid: 4242 });
    expect(store.getJob(job.id)?.ffmpegPid).toBe(4242);
    store.transitionJobState(job.id, "encoding", "verifying");
    expect(store.getJob(job.id)?.ffmpegPid).toBe(4242);
    store.transitionJobState(job.id, "verifying", "done", { outputSize: 5 });
    expect(store.getJob(job.id)?.ffmpegPid).toBeUndefined();
  });

  it("caps retries of failed jobs at maxAttempts", async () => {
    const low = makeJob("low.mkv", 1);
    const high = makeJob("high.mkv", 3);
    for (const j of [low, high]) {
      store.transitionJobState(j.id, "pending", "encoding");
      store.transitionJobState(j.id, "encoding", "failed", { error: "boom" });
    }
    const report = await recoverFolder(store, root);
    expect(store.getJob(low.id)?.state).toBe("pending");
    expect(store.getJob(high.id)?.state).toBe("failed");
    expect(report.jobsExhausted).toContain(high.sourcePath);
    const custom = await recoverFolder(store, root, { maxAttempts: 10 });
    expect(custom.jobsRequeued).toContain(high.sourcePath);
  });

  it("resetJobToPending is state-guarded and clears started_at", () => {
    const job = makeJob("d.mkv");
    store.resetJobToPending(job.id); // pending -> no-op
    expect(store.getJob(job.id)?.attempts).toBe(0);
    store.transitionJobState(job.id, "pending", "encoding", { startedAt: 123 });
    store.resetJobToPending(job.id);
    const j = store.getJob(job.id);
    expect(j?.state).toBe("pending");
    expect(j?.startedAt).toBeUndefined();
    expect(j?.attempts).toBe(1);
  });

  function finish(job: Job, outputSize: number): void {
    store.transitionJobState(job.id, "pending", "encoding");
    store.transitionJobState(job.id, "encoding", "verifying");
    store.transitionJobState(job.id, "verifying", "done", { outputSize });
  }

  it("refreshes outputSize (no re-queue) when a done output exists but changed size", async () => {
    const job = makeJob("e.mkv");
    await writeFile(job.outputPath, "12345");
    finish(job, 999);
    const report = await recoverFolder(store, root);
    expect(report.missingOutputsRequeued).not.toContain(job.sourcePath);
    expect(report.outputSizesRefreshed).toEqual([job.sourcePath]);
    const after = store.getJob(job.id);
    expect(after?.state).toBe("done");
    expect(after?.outputSize).toBe(5);
    expect(after?.attempts).toBe(job.attempts);
  });

  it("requeues done jobs whose output is empty or missing", async () => {
    const empty = makeJob("empty.mkv");
    await writeFile(empty.outputPath, "");
    finish(empty, 100);
    const missing = makeJob("missing.mkv");
    finish(missing, 100);
    const report = await recoverFolder(store, root);
    expect(report.missingOutputsRequeued).toEqual(
      expect.arrayContaining([empty.sourcePath, missing.sourcePath]),
    );
    expect(report.outputSizesRefreshed).toEqual([]);
    expect(store.getJob(empty.id)?.state).toBe("pending");
    expect(store.getJob(missing.id)?.state).toBe("pending");
  });

  it("leaves a done job alone when its output size matches", async () => {
    const job = makeJob("same.mkv");
    await writeFile(job.outputPath, "abc");
    finish(job, 3);
    const report = await recoverFolder(store, root);
    expect(report.outputSizesRefreshed).toEqual([]);
    expect(report.missingOutputsRequeued).toEqual([]);
    expect(store.getJob(job.id)?.state).toBe("done");
  });

  it("keeps verifiable .part files only when requested", async () => {
    const a = makeJob("v1.mkv");
    const partA = `${a.outputPath}.part`;
    await writeFile(partA, "data");
    store.transitionJobState(a.id, "pending", "encoding");
    store.transitionJobState(a.id, "encoding", "verifying");

    const def = await recoverFolder(store, root);
    expect(def.verifiablePartials).toEqual([]);
    await expect(stat(partA)).rejects.toThrow();

    const b = makeJob("v2.mkv");
    const partB = `${b.outputPath}.part`;
    await writeFile(partB, "data");
    store.transitionJobState(b.id, "pending", "encoding");
    store.transitionJobState(b.id, "encoding", "verifying");
    const kept = await recoverFolder(store, root, { keepVerifiableParts: true });
    expect(kept.verifiablePartials).toEqual([{ jobId: b.id, partPath: partB }]);
    expect((await stat(partB)).size).toBe(4);
    expect(store.getJob(b.id)?.state).toBe("pending");
  });

  it("orphan sweep spares young unjournaled parts and files outside Prestron-Encoded", async () => {
    const young = join(encoded, "young.mkv.part");
    const old = join(encoded, "old.mkv.part");
    const outside = join(root, "elsewhere.part");
    await writeFile(young, "x");
    await writeFile(old, "x");
    await writeFile(outside, "x");
    const past = new Date(Date.now() - 3_600_000);
    await utimes(old, past, past);

    const report = await recoverFolder(store, root);
    expect(report.stalePartFilesRemoved).toContain(old);
    await expect(stat(old)).rejects.toThrow();
    expect((await stat(young)).size).toBe(1);
    expect((await stat(outside)).size).toBe(1);
  });
});
