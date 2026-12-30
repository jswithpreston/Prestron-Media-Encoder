/**
 * Output reporters for `prestron encode|resume`.
 *
 *   - text/TTY:     \r progress rewrites on one line.
 *   - text/non-TTY: one line per file start and per ~10% (logs stay greppable).
 *   - --json:       NDJSON events on stdout (progress throttled); human logs on stderr.
 *   - --quiet:      only errors and the final summary line.
 */

import { basename } from "node:path";
import type { EncodeProgress } from "../core/ffmpeg/progressParser.js";
import type { FileRunResult, BatchRunSummary } from "./batchRunner.js";
import { formatBytes, formatSavings } from "./format.js";

export const NDJSON_SCHEMA_VERSION = 1;

export interface ReporterOptions {
  json: boolean;
  quiet: boolean;
  isTty: boolean;
  verbose?: boolean | undefined;
  out?: ((s: string) => void) | undefined;
  err?: ((s: string) => void) | undefined;
  now?: (() => number) | undefined;
  /** Minimum ms between NDJSON progress events per file. Default 1000. */
  progressIntervalMs?: number | undefined;
  /** Non-TTY text: percent step between lines. Default 10. */
  textPercentStep?: number | undefined;
}

export class Reporter {
  private readonly out: (s: string) => void;
  private readonly err: (s: string) => void;
  private readonly now: () => number;
  private lastEmit = 0;
  private lastBucket = -1;
  private current = "";
  private total = 0;

  constructor(private readonly o: ReporterOptions) {
    this.out = o.out ?? ((s) => process.stdout.write(s));
    this.err = o.err ?? ((s) => process.stderr.write(s));
    this.now = o.now ?? Date.now;
  }

  private event(obj: Record<string, unknown>): void {
    this.out(JSON.stringify({ schemaVersion: NDJSON_SCHEMA_VERSION, ...obj }) + "\n");
  }

  /** Human-readable informational line. Stderr in --json mode; hidden by --quiet. */
  info(msg: string): void {
    if (this.o.quiet) return;
    if (this.o.json) this.err(msg + "\n");
    else this.out(msg + "\n");
  }

  /** Always printed, on stderr. */
  error(msg: string): void {
    this.err(msg + "\n");
  }

  batchStart(root: string, total: number): void {
    this.total = total;
    if (this.o.json) this.event({ event: "batch_start", root, files: total });
  }

  fileStart(index: number, source: string, output: string): void {
    this.current = basename(source);
    this.lastBucket = -1;
    this.lastEmit = 0;
    if (this.o.json) {
      this.event({ event: "file_start", index, total: this.total, source, output });
    } else if (!this.o.quiet && !this.o.isTty) {
      this.out(`Encoding [${String(index + 1)}/${String(this.total)}]: ${this.current}\n`);
    }
  }

  phase(index: number, phase: "encoding" | "verifying"): void {
    if (phase === "verifying" && !this.o.json && !this.o.quiet) {
      if (this.o.isTty) this.out(`\r  Verifying: ${this.current} ...               \n`);
      else this.out(`Verifying: ${this.current}\n`);
    }
    if (this.o.json) this.event({ event: "phase", index, phase });
  }

  progress(index: number, source: string, p: EncodeProgress): void {
    const pct = Math.round(p.percentDone);
    if (this.o.json) {
      const t = this.now();
      if (t - this.lastEmit >= (this.o.progressIntervalMs ?? 1000) || pct >= 100) {
        this.lastEmit = t;
        this.event({
          event: "progress",
          index,
          source,
          percent: pct,
          fps: p.fps,
          speed: p.speed,
          outputBytes: p.totalSizeBytes,
        });
      }
      return;
    }
    if (this.o.quiet) return;
    if (this.o.isTty) {
      this.out(`\r  Encoding: ${this.current} ... ${String(pct)}%  `);
      return;
    }
    const step = this.o.textPercentStep ?? 10;
    const bucket = Math.floor(pct / step);
    if (bucket > this.lastBucket && bucket >= 1) {
      this.lastBucket = bucket;
      this.out(`  ${this.current}: ${String(bucket * step)}%\n`);
    }
  }

  fileEnd(r: FileRunResult): void {
    const name = basename(r.sourcePath);
    if (this.o.json) {
      this.event({
        event: "file_end",
        index: r.index,
        source: r.sourcePath,
        output: r.outputPath,
        status: r.status,
        sourceBytes: r.sourceSizeBytes,
        outputBytes: r.outputSizeBytes,
        ...(r.error ? { error: r.error } : {}),
        ...(r.warnings?.length ? { warnings: r.warnings } : {}),
        // Additive (schemaVersion 1 stays compatible): informational lines, not warnings.
        ...(r.notes?.length ? { notes: r.notes } : {}),
      });
      if (r.status === "failed") this.err(`FAILED: ${name}: ${this.shortError(r.error)}\n`);
      return;
    }
    const clear = this.o.isTty && !this.o.quiet ? "\r" : "";
    switch (r.status) {
      case "done":
        if (!this.o.quiet) {
          for (const n of r.notes ?? [])
            this.out(`${clear}  note: ${basename(r.outputPath)}: ${n}\n`);
          for (const w of r.warnings ?? [])
            this.out(`${clear}  warning: ${basename(r.outputPath)}: ${w}\n`);
          this.out(
            `${clear}  DONE: ${basename(r.outputPath)}  ${formatBytes(r.sourceSizeBytes)} -> ${formatBytes(r.outputSizeBytes ?? 0)}  ${formatSavings(r.sourceSizeBytes, r.outputSizeBytes ?? 0)}\n`,
          );
        }
        break;
      case "skipped":
        if (!this.o.quiet) this.out(`  SKIP (exists): ${basename(r.outputPath)}\n`);
        break;
      case "interrupted":
        this.err(`${clear}  INTERRUPTED: ${name}\n`);
        break;
      case "failed":
        this.err(`${clear}  FAILED:   ${name}\n           ${this.shortError(r.error)}\n`);
        break;
    }
  }

  private shortError(error: string | undefined): string {
    if (!error) return "Unknown error";
    if (this.o.verbose) return error;
    const lines = error
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    return lines[lines.length - 1] ?? "Unknown error";
  }

  summary(
    s: BatchRunSummary,
    extra: { probeFailures: number; outputDirs: string[]; exitCode: number },
  ): void {
    const failed = s.failed + extra.probeFailures;
    if (this.o.json) {
      this.event({
        event: "batch_end",
        status: s.batchStatus,
        done: s.done,
        failed,
        skipped: s.skipped,
        interrupted: s.interrupted,
        unprocessed: s.unprocessed,
        savedBytes: s.doneSourceBytes - s.doneOutputBytes,
        exitCode: extra.exitCode,
      });
      return;
    }
    const line = `Done: ${String(s.done)}  Failed: ${String(failed)}  Skipped: ${String(s.skipped)}${
      s.interrupted + s.unprocessed > 0
        ? `  Incomplete: ${String(s.interrupted + s.unprocessed)}`
        : ""
    }`;
    if (this.o.quiet) {
      this.out(line + "\n");
      return;
    }
    this.out("\n-----------------------------------------\n");
    this.out(line + "\n");
    if (s.done > 0) {
      this.out(`Total savings: ${formatSavings(s.doneSourceBytes, s.doneOutputBytes)}\n`);
    }
    for (const d of extra.outputDirs) this.out(`Output folder: ${d}\n`);
  }
}
