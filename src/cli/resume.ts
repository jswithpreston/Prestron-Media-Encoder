/**
 * `prestron resume [path]` — resume an interrupted batch from the journal.
 *
 * Uses the options stored with the batch as defaults (explicit flags win).
 * `--dry-run` is strictly read-only: it never runs recovery or takes the lock.
 */

import { Command } from "commander";
import { resolve } from "node:path";
import { stat } from "node:fs/promises";
import { openJournalStore } from "../core/jobs/journalDb.js";
import type { Job, JournalStore, JobState } from "../core/jobs/journalStore.js";
import { binariesFromCommand } from "./binaries.js";
import { parseStoredOptions, type NormalizedOptions } from "./batchOptions.js";
import { findLatestBatch } from "./batchRunner.js";
import { addPlanningOptions, explicitFlags, runEncodeFlow, type FlowFlags } from "./encode.js";
import { EXIT_CODES_HELP, EXIT_OK } from "./errors.js";

export interface RequeueEntry {
  sourcePath: string;
  state: JobState;
  reason: string;
  attempts: number;
}

export interface ResumeInspection {
  rootPath: string;
  batchId: string | null;
  batchStatus: string | null;
  storedOptions: NormalizedOptions | null;
  wouldRequeue: RequeueEntry[];
  upToDate: number;
}

/** Latest job per source path (older/superseded rows ignored). */
export function latestJobsBySource(jobs: Job[]): Job[] {
  const m = new Map<string, Job>();
  for (const j of jobs) m.set(j.sourcePath, j);
  return [...m.values()];
}

/** Read-only: what would `resume` re-queue? Never mutates the journal or disk. */
export async function inspectResume(
  store: JournalStore,
  rootPath: string,
): Promise<ResumeInspection> {
  const batch = findLatestBatch(store, rootPath);
  const jobs = latestJobsBySource(store.getJobsForRoot(rootPath));
  const wouldRequeue: RequeueEntry[] = [];
  let upToDate = 0;
  for (const j of jobs) {
    const segs = store.getJobSegments(j.id);
    const verified = segs.filter((g) => g.state === "verified").length;
    const checkpoint =
      verified > 0 && j.state !== "failed" && j.state !== "done"
        ? ` (resumes mid-file: ${String(verified)}/${String(segs.length)} segments verified)`
        : "";
    const entry = (reason: string): RequeueEntry => ({
      sourcePath: j.sourcePath,
      state: j.state,
      reason: reason + checkpoint,
      attempts: j.attempts,
    });
    switch (j.state) {
      case "pending":
        wouldRequeue.push(entry("not started"));
        break;
      case "encoding":
      case "verifying":
        wouldRequeue.push(entry("was running when the previous run stopped"));
        break;
      case "interrupted":
        wouldRequeue.push(entry("interrupted"));
        break;
      case "failed":
        wouldRequeue.push(entry(`failed: ${j.error ?? "unknown error"}`));
        break;
      case "done": {
        let ok: boolean;
        try {
          ok = (await stat(j.outputPath)).size > 0;
        } catch {
          ok = false;
        }
        if (ok) upToDate++;
        else wouldRequeue.push(entry("output file is missing"));
        break;
      }
      case "skipped":
        break;
    }
  }
  return {
    rootPath,
    batchId: batch?.id ?? null,
    batchStatus: batch?.status ?? null,
    storedOptions: batch ? parseStoredOptions(batch.optionsJson) : null,
    wouldRequeue,
    upToDate,
  };
}

export function makeResumeCommand(): Command {
  const cmd = new Command("resume")
    .argument("[path]", "Directory to resume encoding", ".")
    .description("Resume interrupted batch encoding from the journal")
    .option("--dry-run", "List what would be re-queued without changing anything")
    .option("--json", "Machine-readable output (NDJSON events, or JSON for --dry-run)")
    .option("--quiet", "Only print errors and the final summary")
    .option("--no-banner", "Do not print the start banner")
    .option("--verbose", "Show detailed verbose logs including full ffmpeg error output")
    .option("--ffmpeg-path <path>", "Override ffmpeg binary path (env: PRESTRON_FFMPEG)")
    .option("--ffprobe-path <path>", "Override ffprobe binary path (env: PRESTRON_FFPROBE)");
  addPlanningOptions(cmd);
  cmd.addHelpText("after", EXIT_CODES_HELP);

  cmd.action(async (pathArg: string, _o: unknown, command: Command) => {
    const opts = command.optsWithGlobals<{
      dryRun?: boolean;
      json?: boolean;
      quiet?: boolean;
      banner?: boolean;
      verbose?: boolean;
    }>();
    const dir = resolve(pathArg);

    if (opts.dryRun) {
      const store = openJournalStore();
      try {
        const info = await inspectResume(store, dir);
        if (opts.json) {
          console.log(JSON.stringify(info, null, 2));
        } else if (info.batchId === null && info.wouldRequeue.length === 0) {
          console.log(`No previous batch found for ${dir}. Nothing to resume.`);
        } else {
          console.log(
            `Batch ${info.batchId ?? "?"} (${info.batchStatus ?? "?"}) in ${dir}: ` +
              `${String(info.wouldRequeue.length)} job(s) would be re-queued, ${String(info.upToDate)} up to date.`,
          );
          if (info.storedOptions) {
            const so = info.storedOptions;
            console.log(
              `Stored options: kind=${so.kind ?? "auto"} profile=${so.profile} crf=${so.crf === null ? "auto" : String(so.crf)} ` +
                `preset=${so.preset ?? "auto"} force=${String(so.force)} overwrite=${String(so.overwrite)} ` +
                `resumable=${so.resumable === null ? "auto" : String(so.resumable)}` +
                (so.options.length > 0 ? ` options=${so.options.join(",")}` : ""),
            );
          }
          for (const r of info.wouldRequeue) {
            console.log(`  [${r.state}] ${r.sourcePath} -- ${r.reason}`);
          }
          console.log(
            "(dry run: nothing was changed; new/changed files are picked up on a real resume)",
          );
        }
      } finally {
        store.close();
      }
      return;
    }

    const flags: FlowFlags = {
      json: Boolean(opts.json),
      quiet: Boolean(opts.quiet),
      banner: opts.banner !== false,
      verbose: Boolean(opts.verbose),
    };
    const code = await runEncodeFlow({
      dir,
      raw: explicitFlags(command),
      flags,
      bins: binariesFromCommand(command),
    });
    if (code !== EXIT_OK) process.exitCode = code;
  });
  return cmd;
}
