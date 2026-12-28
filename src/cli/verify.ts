/**
 * `prestron verify <path> [--json]` — re-probe sources against their encoded
 * outputs using the same checks applied before promotion (core/verify).
 *
 * Pairs come from journal jobs in state "done"; files with no journal job are
 * matched by name to Prestron-Encoded/<stem>.mkv.
 */

import { Command } from "commander";
import { resolve, join, parse } from "node:path";
import { stat } from "node:fs/promises";
import { scanDirectory } from "../core/scanner/index.js";
import { probeFile } from "../core/probe/index.js";
import { verifyOutput } from "../core/verify/index.js";
import { buildVerifyOptions } from "./batchRunner.js";
import { openJournalStore } from "../core/jobs/journalDb.js";
import type { JournalStore } from "../core/jobs/journalStore.js";
import type { ProcessRunner } from "../core/ffmpeg/capabilities.js";
import { execaRunner } from "../platform/execaRunner.js";
import { binariesFromCommand, type Binaries } from "./binaries.js";
import { latestJobsBySource } from "./resume.js";
import { EXIT_FAILURES, EXIT_OK } from "./errors.js";

export type VerifyStatus = "ok" | "failed" | "missing-output" | "missing-source" | "probe-error";

export interface VerifyEntry {
  source: string;
  output: string | null;
  status: VerifyStatus;
  failedCheck?: string;
  error?: string;
}

async function exists(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isFile();
  } catch {
    return false;
  }
}

export async function verifyFolder(
  store: JournalStore,
  rootPath: string,
  bins: Binaries,
  runner: ProcessRunner = execaRunner,
): Promise<VerifyEntry[]> {
  const pairs = new Map<string, string | null>();
  for (const j of latestJobsBySource(store.getJobsForRoot(rootPath))) {
    if (j.state === "done") pairs.set(j.sourcePath, j.outputPath);
  }
  const scan = await scanDirectory(rootPath);
  for (const f of scan.files) {
    if (pairs.has(f.path)) continue;
    const candidate = join(f.parentDir, "Prestron-Encoded", `${parse(f.path).name}.mkv`);
    if (await exists(candidate)) pairs.set(f.path, candidate);
  }

  const entries: VerifyEntry[] = [];
  for (const [source, output] of pairs) {
    if (!output || !(await exists(output))) {
      entries.push({ source, output, status: "missing-output" });
      continue;
    }
    if (!(await exists(source))) {
      entries.push({ source, output, status: "missing-source" });
      continue;
    }
    try {
      const src = await probeFile(source, runner, {
        ffprobeBinary: bins.ffprobePath,
        timeoutMs: 30_000,
      });
      const r = await verifyOutput(
        output,
        runner,
        buildVerifyOptions(src),
        bins.ffprobePath,
        bins.ffmpegPath,
      );
      entries.push(
        r.ok
          ? { source, output, status: "ok" }
          : { source, output, status: "failed", failedCheck: r.failedCheck ?? "unknown" },
      );
    } catch (err) {
      entries.push({
        source,
        output,
        status: "probe-error",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return entries;
}

export function makeVerifyCommand(): Command {
  return new Command("verify")
    .argument("<path>", "Directory whose encoded outputs should be re-verified")
    .description("Re-verify encoded outputs against their sources (probe + decode checks)")
    .option("--json", "Output JSON")
    .option("--ffmpeg-path <path>", "Override ffmpeg binary path (env: PRESTRON_FFMPEG)")
    .option("--ffprobe-path <path>", "Override ffprobe binary path (env: PRESTRON_FFPROBE)")
    .action(async (pathArg: string, opts: { json?: boolean }, command: Command) => {
      const rootPath = resolve(pathArg);
      const store = openJournalStore();
      try {
        const entries = await verifyFolder(store, rootPath, binariesFromCommand(command));
        const bad = entries.filter((e) => e.status !== "ok");
        if (opts.json) {
          console.log(
            JSON.stringify(
              { rootPath, checked: entries.length, failed: bad.length, entries },
              null,
              2,
            ),
          );
        } else if (entries.length === 0) {
          console.log(`No encoded outputs found to verify in ${rootPath}.`);
        } else {
          for (const e of entries) {
            const detail = e.failedCheck ?? e.error ?? "";
            console.log(
              `  ${e.status.toUpperCase().padEnd(15)} ${e.output ?? e.source}${detail ? ` (${detail})` : ""}`,
            );
          }
          console.log(
            `\nVerified ${String(entries.length)} file(s): ${String(entries.length - bad.length)} ok, ${String(bad.length)} problem(s).`,
          );
        }
        if (bad.length > 0) process.exitCode = EXIT_FAILURES;
        else process.exitCode = EXIT_OK;
      } finally {
        store.close();
      }
    });
}
