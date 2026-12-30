/**
 * `prestron encode [path]` — probe -> plan -> encode -> verify -> promote.
 *
 * Modes:
 *   --dry-run   Print plan + exact ffmpeg args; write nothing.
 *   --yes / -y  Non-interactive encode: runs immediately without confirmation.
 *
 * The real run delegates to the shared batch runner (src/cli/batchRunner.ts)
 * which the TUI also uses. Exit codes are documented in src/cli/errors.ts.
 */

import { Command } from "commander";
import { resolve, basename } from "node:path";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { scanDirectory } from "../core/scanner/index.js";
import { probeFile, type MediaInfo } from "../core/probe/index.js";
import { buildArgs } from "../core/ffmpeg/argBuilder.js";
import { openJournalStore } from "../core/jobs/journalDb.js";
import type { JournalStore } from "../core/jobs/journalStore.js";
import type { VideoAction } from "../core/policy/planBuilder.js";
import type { FfmpegCapabilities } from "../core/ffmpeg/capabilities.js";
import { execaRunner } from "../platform/execaRunner.js";
import { setResumeHint } from "../platform/signals.js";
import { MEDIA_KINDS, scanOptionsForKind, mediaNoun } from "./kinds.js";
import { getCapabilities } from "./getCapabilities.js";
import { binariesFromCommand, type Binaries } from "./binaries.js";
import {
  parseStoredOptions,
  validateFlags,
  type NormalizedOptions,
  type RawOptionFlags,
} from "./batchOptions.js";
import {
  buildFilePlan,
  checkDiskPerOutputDir,
  disambiguateRunFiles,
  findLatestBatch,
  openBatchSession,
  persistBatchOptions,
  runBatch,
  type RunFile,
} from "./batchRunner.js";
import { Reporter } from "./reporter.js";
import { AUDIO_CHOICES } from "./config.js";
import { loadFolderMemory, saveFolderMemory, type RememberedOptions } from "./folderMemory.js";
import { kindNote, rememberableFromFlags, resolveLayeredOptions } from "./optionLayers.js";
import {
  ExitError,
  EXIT_CODES_HELP,
  EXIT_DISK,
  EXIT_FAILURES,
  EXIT_INCOMPLETE,
  EXIT_OK,
  EXIT_USAGE,
} from "./errors.js";

export { formatBytes, formatSavings } from "./format.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface DryRunError {
  file: string;
  error: string | null;
}

interface DryRunSuccess {
  file: string;
  outputFile: string;
  videoAction: VideoAction;
  mediaClass: "video" | "audio";
  audio?: { codec: string; bitrateKbps?: number; ext?: string } | undefined;
  profile: string;
  crf: number;
  preset: string;
  reasons: string[];
  warnings: string[];
  droppedStreams: { index: number; type: string; codec: string; reason: string }[];
  ffmpegArgs: string[];
}

type DryRunResultItem = DryRunError | DryRunSuccess;

export interface EncodeOpts extends RawOptionFlags {
  dryRun?: boolean;
  yes?: boolean;
  json?: boolean;
  quiet?: boolean;
  banner?: boolean;
  verbose?: boolean;
  ffmpegPath?: string;
  ffprobePath?: string;
}

export interface FlowFlags {
  json: boolean;
  quiet: boolean;
  banner: boolean;
  verbose: boolean;
}

/** Collect only flags the user typed (not commander defaults). */
export function explicitFlags(cmd: Command): RawOptionFlags {
  const o = cmd.opts<Record<string, unknown>>();
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(o)) {
    const src = cmd.getOptionValueSource(key);
    if (src === "cli" || src === "env") out[key] = o[key];
  }
  return out;
}

// ---------------------------------------------------------------------------
// Shared flow (used by `encode --yes` and `resume`)
// ---------------------------------------------------------------------------

export interface FlowContext {
  dir: string;
  raw: RawOptionFlags;
  flags: FlowFlags;
  bins: Binaries;
  /** Where the store comes from (tests inject; default opens the XDG journal). */
  openStore?: (() => JournalStore) | undefined;
  /** Output sinks (tests). */
  out?: ((s: string) => void) | undefined;
  err?: ((s: string) => void) | undefined;
  isTty?: boolean | undefined;
  caps?: FfmpegCapabilities | undefined;
  /** Folder memory to apply (tests); default reads the memory file. */
  memory?: RememberedOptions | null | undefined;
  /** Write the chosen kind/options to folder memory (default true). */
  remember?: boolean | undefined;
}

export interface ResolveExtras {
  /** Remembered options for the folder; default reads the folder memory file. */
  memory?: RememberedOptions | null | undefined;
  /** Receives informational notes (e.g. "using remembered kind"). */
  note?: ((m: string) => void) | undefined;
}

/**
 * Resolve options for encode/resume. Precedence: explicit flags > active
 * batch options > folder memory > earlier batch options > config > kind preset
 * (see src/cli/optionLayers.ts).
 */
export function resolveFlowOptions(
  store: JournalStore,
  dir: string,
  raw: RawOptionFlags,
  warn: (m: string) => void,
  extras: ResolveExtras = {},
): NormalizedOptions {
  validateFlags(raw);
  const latest = findLatestBatch(store, dir);
  const stored = latest ? parseStoredOptions(latest.optionsJson) : null;
  const storedActive = latest?.status === "active";
  if (storedActive && stored && raw.profile !== undefined && raw.profile !== stored.profile) {
    warn(
      `Warning: active batch was started with profile "${stored.profile}" but --profile ${raw.profile} was given; using "${raw.profile}".`,
    );
  }
  if (storedActive && stored?.kind != null && raw.kind !== undefined && raw.kind !== stored.kind) {
    throw new ExitError(
      EXIT_USAGE,
      `Error: the active batch in ${dir} was started with --kind ${stored.kind}; cannot switch to ${raw.kind} mid-batch. Finish or discard the batch first.`,
    );
  }
  const memory = extras.memory !== undefined ? extras.memory : loadFolderMemory(dir);
  const { options, kindSource } = resolveLayeredOptions({
    cli: raw,
    stored,
    storedActive,
    memory,
  });
  const note = kindNote(options.kind, kindSource);
  if (note) extras.note?.(note);
  return options;
}

/** Probe + plan + run. Returns the process exit code. */
export async function runEncodeFlow(ctx: FlowContext): Promise<number> {
  const { dir, flags, bins } = ctx;
  const reporter = new Reporter({
    json: flags.json,
    quiet: flags.quiet,
    isTty: ctx.isTty ?? process.stdout.isTTY,
    verbose: flags.verbose,
    out: ctx.out,
    err: ctx.err,
  });

  validateFlags(ctx.raw);
  const caps = ctx.caps ?? (await getCapabilities(bins.ffmpegPath));

  const store = (ctx.openStore ?? (() => openJournalStore()))();
  let release: (() => void) | null = null;
  try {
    for (const w of store.warnings ?? []) reporter.error(`Warning: ${w}`);
    const options = resolveFlowOptions(
      store,
      dir,
      ctx.raw,
      (m) => {
        reporter.error(m);
      },
      {
        memory: ctx.memory,
        note: (m) => {
          reporter.info(m);
        },
      },
    );
    const scanResult = await scanDirectory(dir, scanOptionsForKind(options.kind));

    if (scanResult.files.length === 0) {
      reporter.info(`No ${mediaNoun(options.kind)} files found in: ${dir}`);
      if (flags.json) reporter.batchStart(dir, 0);
      return EXIT_OK;
    }

    // Lock FIRST, then recovery, then batch.
    const session = await openBatchSession({ store, rootDir: dir, options });
    release = session.release;
    setResumeHint(dir);
    // Remember what the user chose for this folder (never config-derived fills).
    if (ctx.remember !== false) {
      saveFolderMemory(dir, {
        ...(options.kind !== null ? { kind: options.kind, options: options.options } : {}),
        ...rememberableFromFlags(ctx.raw),
      });
    }
    // Remember explicit overrides (incl. --kind) for later resumes.
    if (!persistBatchOptions(store, session.batch, options) && Object.keys(ctx.raw).length > 0) {
      reporter.error(
        "Warning: could not store the new options with the batch (journal limitation).",
      );
    }

    for (const p of session.recovery.stalePartFilesRemoved) {
      reporter.info(`  [Recovery] Removed stale part file: ${basename(p)}`);
    }
    for (const p of session.recovery.missingOutputsRequeued) {
      reporter.info(
        `  [Recovery] Output missing or empty for previously completed job; re-queued: ${basename(p)}`,
      );
    }
    for (const p of session.recovery.outputSizesRefreshed) {
      reporter.info(`  [Recovery] Output size changed; journal updated: ${basename(p)}`);
    }
    for (const p of session.recovery.jobsRequeued) {
      reporter.info(`  [Recovery] Re-queued job: ${basename(p)}`);
    }
    for (const p of session.recovery.jobsExhausted) {
      reporter.error(`  [Recovery] Failed, retries exhausted (not re-queued): ${basename(p)}`);
    }
    for (const s of session.recovery.pidsSkipped) {
      reporter.info(`  [Recovery] Did not signal PID ${String(s.pid)}: ${s.reason}`);
    }
    for (const r of session.recovery.resumableJobs) {
      reporter.info(
        `  [Recovery] Resumable: ${basename(r.sourcePath)} (${String(r.verified)}/${String(r.total)} segments verified)`,
      );
    }
    for (const d of session.recovery.segmentDirsRemoved) {
      reporter.info(`  [Recovery] Removed segment checkpoints: ${basename(d)}`);
    }
    for (const pid of session.recovery.pidsStillRunning) {
      reporter.error(`  [Recovery] ffmpeg PID ${String(pid)} from a previous run is still running`);
    }

    if (flags.banner) {
      reporter.info(`\nEncoding ${String(scanResult.files.length)} file(s) in ${dir}\n`);
    }

    // --- Probe all files, build plans ---
    const runFiles: RunFile[] = [];
    let probeFailures = 0;
    for (const sf of scanResult.files) {
      let mediaInfo: MediaInfo;
      try {
        mediaInfo = await probeFile(sf.path, execaRunner, {
          ffprobeBinary: bins.ffprobePath,
          timeoutMs: 30_000,
        });
      } catch (err) {
        probeFailures++;
        const msg = err instanceof Error ? err.message : String(err);
        reporter.error(`  SKIP (probe error): ${basename(sf.path)}: ${msg}`);
        continue;
      }
      let plan;
      try {
        plan = buildFilePlan(sf, mediaInfo, caps, options);
      } catch (err) {
        probeFailures++;
        reporter.error(
          `  SKIP (plan error): ${basename(sf.path)}: ${err instanceof Error ? err.message : String(err)}`,
        );
        continue;
      }
      if (plan.mediaClass === "audio") {
        for (const w of plan.warnings) reporter.info(`  Warning (${basename(sf.path)}): ${w}`);
      }
      runFiles.push({
        plan,
        mediaInfo,
        sourceSizeBytes: mediaInfo.sizeBytes,
        sourceMtimeMs: sf.mtimeMs,
      });
    }

    runFiles.splice(0, runFiles.length, ...disambiguateRunFiles(runFiles));

    if (runFiles.length === 0) {
      reporter.info("No encodable files found.");
      return probeFailures > 0 ? EXIT_FAILURES : EXIT_OK;
    }

    // --- Disk space: once per distinct output dir ---
    const disk = await checkDiskPerOutputDir(runFiles, options.resumable);
    if (!disk.ok) {
      throw new ExitError(EXIT_DISK, `\nError: ${disk.failure ?? "Insufficient disk space"}`);
    }
    for (const m of disk.messages) reporter.info(`  ${m}`);
    reporter.info("");

    // --- Encode ---
    const controller = new AbortController();
    reporter.batchStart(dir, runFiles.length);
    const summary = await runBatch({
      store,
      batch: session.batch,
      files: runFiles,
      caps,
      ffmpegPath: bins.ffmpegPath,
      ffprobePath: bins.ffprobePath,
      overwrite: options.overwrite,
      controller,
      runner: execaRunner,
      verifiablePartials: session.recovery.verifiablePartials,
      resumable: options.resumable,
      events: {
        onFileStart: (i, f) => {
          reporter.fileStart(i, f.plan.sourceFile, f.plan.outputFile);
        },
        onPhase: (i, p) => {
          reporter.phase(i, p);
        },
        onProgress: (i, p) => {
          const f = runFiles[i];
          if (f) reporter.progress(i, f.plan.sourceFile, p);
        },
        onFileEnd: (_i, r) => {
          reporter.fileEnd(r);
        },
      },
    });

    const failedTotal = summary.failed + probeFailures;
    const exitCode =
      failedTotal > 0
        ? EXIT_FAILURES
        : summary.aborted || summary.unprocessed > 0 || summary.interrupted > 0
          ? EXIT_INCOMPLETE
          : EXIT_OK;
    const outputDirs = [...new Set(runFiles.map((f) => f.plan.estimatedOutputDir))];
    reporter.summary(summary, { probeFailures, outputDirs, exitCode });
    if (exitCode === EXIT_INCOMPLETE) {
      reporter.error(`Run incomplete. Continue with: prestron resume ${dir}`);
    }
    return exitCode;
  } finally {
    release?.();
    store.close();
    setResumeHint(null);
  }
}

// ---------------------------------------------------------------------------
// Dry run
// ---------------------------------------------------------------------------

async function runDryRun(
  dir: string,
  raw: RawOptionFlags,
  flags: FlowFlags,
  bins: Binaries,
): Promise<number> {
  validateFlags(raw);
  const { options, kindSource } = resolveLayeredOptions({
    cli: raw,
    memory: loadFolderMemory(dir),
  });
  const note = kindNote(options.kind, kindSource);
  if (note && !flags.json) console.error(note);
  const caps = await getCapabilities(bins.ffmpegPath);
  const scanResult = await scanDirectory(dir, scanOptionsForKind(options.kind));

  if (scanResult.files.length === 0) {
    if (flags.json) console.log("[]");
    else console.log(`No ${mediaNoun(options.kind)} files found in: ${dir}`);
    return EXIT_OK;
  }

  const dryRunResults: DryRunResultItem[] = [];
  const planned: {
    sf: (typeof scanResult.files)[number];
    plan: ReturnType<typeof buildFilePlan>;
  }[] = [];
  for (const sf of scanResult.files) {
    let mediaInfo: MediaInfo | null = null;
    let probeError: string | null = null;
    try {
      mediaInfo = await probeFile(sf.path, execaRunner, {
        ffprobeBinary: bins.ffprobePath,
        timeoutMs: 30_000,
      });
    } catch (err) {
      probeError = err instanceof Error ? err.message : String(err);
    }
    if (!mediaInfo) {
      dryRunResults.push({ file: sf.path, error: probeError });
      continue;
    }
    try {
      planned.push({ sf, plan: buildFilePlan(sf, mediaInfo, caps, options, true) });
    } catch (err) {
      dryRunResults.push({
        file: sf.path,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  const uniquePlans = disambiguateRunFiles(planned.map((x) => ({ plan: x.plan })));
  planned.forEach((x, i) => {
    const plan = uniquePlans[i]?.plan ?? x.plan;
    dryRunResults.push({
      file: x.sf.path,
      outputFile: plan.outputFile,
      videoAction: plan.videoAction,
      mediaClass: plan.mediaClass ?? "video",
      ...(plan.audio
        ? {
            audio: {
              codec: plan.audio.codec,
              ...(plan.audio.bitrateKbps !== undefined
                ? { bitrateKbps: plan.audio.bitrateKbps }
                : {}),
              ...(plan.audio.ext !== undefined ? { ext: plan.audio.ext } : {}),
            },
          }
        : {}),
      profile: plan.profile.name,
      crf: plan.profile.crf,
      preset: plan.profile.preset,
      reasons: plan.reasons,
      warnings: plan.warnings,
      droppedStreams: plan.droppedStreams ?? [],
      ffmpegArgs: buildArgs(plan, caps),
    });
  });

  const probeFailures = dryRunResults.filter((r) => "error" in r).length;

  if (flags.json) {
    console.log(JSON.stringify(dryRunResults, null, 2));
    return probeFailures > 0 ? EXIT_FAILURES : EXIT_OK;
  }

  console.log(`[DRY RUN] ${String(dryRunResults.length)} file(s) in ${dir}\n`);
  for (const r of dryRunResults) {
    console.log(`-- ${r.file}`);
    if ("error" in r) {
      console.log(`   ERROR: ${r.error ?? "probe failed"}`);
      continue;
    }
    console.log(`   Output:  ${r.outputFile}`);
    if (r.mediaClass === "audio") {
      const a = r.audio;
      console.log(
        `   Action:  audio-only  Codec: ${a?.codec ?? "?"}${a?.bitrateKbps ? ` ${String(a.bitrateKbps)} kbps` : ""}  Ext: .${a?.ext ?? "?"}`,
      );
    } else {
      console.log(
        `   Action:  ${r.videoAction}  Profile: ${r.profile}  CRF: ${String(r.crf)}  Preset: ${r.preset}`,
      );
    }
    for (const w of r.warnings) console.log(`   Warning: ${w}`);
    for (const d of r.droppedStreams) {
      console.log(`   Dropped: stream #${String(d.index)} (${d.type}/${d.codec}): ${d.reason}`);
    }
    if (r.ffmpegArgs.length > 0) {
      console.log(
        `   ffmpeg ${r.ffmpegArgs.map((a) => (a.includes(" ") ? `"${a}"` : a)).join(" ")}`,
      );
    }
    console.log("");
  }
  return probeFailures > 0 ? EXIT_FAILURES : EXIT_OK;
}

// ---------------------------------------------------------------------------
// Command
// ---------------------------------------------------------------------------

function collectOption(value: string, previous: string[] | undefined): string[] {
  return [...(previous ?? []), value];
}

/** Add the planning flags shared by encode and resume. */
export function addPlanningOptions(cmd: Command): Command {
  return cmd
    .option("--kind <kind>", `Media kind preset: ${MEDIA_KINDS.join("|")}`)
    .option("--profile <name>", "Profile: auto|movie|series|anime|conservative (default: auto)")
    .option("--crf <n>", "Override CRF (0-51)")
    .option("--preset <name>", "Override x265 preset")
    .option("--audio <recipe>", `Audio recipe: ${AUDIO_CHOICES.join("|")} (default: from the kind)`)
    .option(
      "--force",
      "Re-encode video even if the source is already HEVC/AV1/VP9 (otherwise the video stream is copied)",
    )
    .option("--overwrite", "Overwrite existing output files")
    .option("--naming-template <tpl>", "Output file naming template")
    .option("--no-branding", "Do not embed the 'Encoded by PrestonCash' metadata tag")
    .option(
      "--option <id>",
      'Kind option to apply, repeatable (e.g. --option crf-18 --option subs-eng); list them with "prestron kinds"',
      collectOption,
    )
    .option(
      "--resumable",
      "Encode video in checkpointed segments so an interrupted file resumes mid-file (default: on for video over 20 min)",
    )
    .option(
      "--no-resumable",
      "Always encode each file in one pass (restart from zero if interrupted)",
    );
}

export function makeEncodeCommand(): Command {
  const cmd = new Command("encode")
    .argument("[path]", "Directory to encode", ".")
    .description("Encode video files in a folder to HEVC")
    .option("--dry-run", "Print plan + ffmpeg args without encoding")
    .option("-y, --yes", "Skip confirmation prompts and start encoding immediately")
    .option("--json", "Machine-readable output: JSON for --dry-run, NDJSON events when encoding")
    .option("--quiet", "Only print errors and the final summary")
    .option("--no-banner", "Do not print the start banner")
    .option("--verbose", "Show detailed verbose logs including full ffmpeg error output")
    .option("--ffmpeg-path <path>", "Override ffmpeg binary path (env: PRESTRON_FFMPEG)")
    .option("--ffprobe-path <path>", "Override ffprobe binary path (env: PRESTRON_FFPROBE)");
  addPlanningOptions(cmd);
  cmd.addHelpText("after", EXIT_CODES_HELP);

  cmd.action(async (pathArg: string, _opts: EncodeOpts, command: Command) => {
    const opts = command.optsWithGlobals<EncodeOpts>();
    if (!opts.dryRun && !opts.yes) {
      throw new ExitError(
        EXIT_USAGE,
        "Specify --dry-run to preview the plan, or --yes to start encoding immediately.",
      );
    }
    const dir = resolve(pathArg);
    const bins = binariesFromCommand(command);
    const raw = explicitFlags(command);
    const flags: FlowFlags = {
      json: Boolean(opts.json),
      quiet: Boolean(opts.quiet),
      banner: opts.banner !== false,
      verbose: Boolean(opts.verbose),
    };
    const code = opts.dryRun
      ? await runDryRun(dir, raw, flags, bins)
      : await runEncodeFlow({ dir, raw, flags, bins });
    if (code !== EXIT_OK) process.exitCode = code;
  });
  return cmd;
}

// ---------------------------------------------------------------------------
// Utility exported for integration tests
// ---------------------------------------------------------------------------

/**
 * Compute the SHA-256 hash of a file's contents.
 * Used in integration tests to verify originals are byte-identical after encoding.
 */
export async function sha256File(filePath: string): Promise<string> {
  const buf = await readFile(filePath);
  return createHash("sha256").update(buf).digest("hex");
}
