/**
 * FFmpeg encode runner.
 *
 * Spawns ffmpeg via execa (never via shell), streams -progress output,
 * supports graceful cancellation via AbortSignal (SIGTERM → wait 5 s → SIGKILL),
 * and cleans up the .part file on abort.
 *
 * The `-progress pipe:1` flag is injected just before the output file argument
 * (i.e. just before the last element of the args array).
 */

import { execa } from "execa";
import { unlink, stat } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import { ProgressParser, type EncodeProgress } from "./progressParser.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface EncodeRunOptions {
  /** Called for each parsed progress frame. */
  onProgress?: ((p: EncodeProgress) => void) | undefined;
  /** Abort to cancel the encode (SIGTERM → 5 s → SIGKILL + .part cleanup). */
  signal?: AbortSignal | undefined;
  /** Override the ffmpeg binary path. Default: "ffmpeg". */
  ffmpegBinary?: string | undefined;
  /** Source duration in seconds, used to compute percentDone. */
  sourceDurationSecs?: number | undefined;
  /** Called synchronously right after the ffmpeg child is spawned, with its PID.
   * Allows the caller to record the PID for orphan-process cleanup on kill -9. */
  onChildStart?: ((pid: number) => void) | undefined;
  /** Milliseconds between SIGTERM and SIGKILL on abort. Default: 5000. */
  killGraceMs?: number | undefined;
}

export interface EncodeResult {
  ok: boolean;
  exitCode: number;
  durationMs: number;
  /** Size of the output .part file after encode, 0 if not found. */
  outputSizeBytes: number;
  /** PID of the ffmpeg child process (for orphan cleanup on kill -9). */
  ffmpegPid: number;
  /** The real ffmpeg error lines (or the stderr tail when no error line is recognisable). */
  error?: string | undefined;
  /** True when the encode was cancelled via the abort signal. */
  aborted?: boolean | undefined;
}

const STDERR_TAIL_BYTES = 8192;
const ERROR_LINE_RE =
  /error|invalid|fail|unable|cannot|can't|could not|no such|not found|unsupported|unknown|already exists|permission|denied|no space|conversion|not supported|does not|incorrect/i;

/** Pick the lines of an ffmpeg stderr tail that look like real errors. */
export function extractErrorLines(stderrTail: string, maxLines = 8): string {
  const lines = stderrTail
    .split(/\r?\n|\r/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  const errs = lines.filter((l) => ERROR_LINE_RE.test(l));
  const chosen = errs.length > 0 ? errs : lines;
  return chosen.slice(-maxLines).join("\n");
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

/**
 * Run ffmpeg with the given argument array.
 *
 * @param args   The full arg array as produced by buildArgs() — must end with
 *               the .part file path. The runner inserts `-progress pipe:1`
 *               just before the last argument.
 * @param opts   Optional progress callback, abort signal, and binary override.
 * @returns A promise that resolves only after the ffmpeg child has exited (and,
 *          on abort/failure, the .part file has been removed). Aborting the
 *          signal and awaiting this promise is therefore a complete
 *          "abort and wait" — no separate helper is needed.
 */
export async function runEncode(args: string[], opts?: EncodeRunOptions): Promise<EncodeResult> {
  const ffmpegBinary = opts?.ffmpegBinary ?? "ffmpeg";
  const sourceDurationSecs = opts?.sourceDurationSecs ?? 0;

  // The last arg is always the .part output path. Insert -progress pipe:1 before it.
  const partFilePath = args[args.length - 1] ?? "";
  const finalArgs = [...args.slice(0, args.length - 1), "-progress", "pipe:1", partFilePath];

  const parser = new ProgressParser(sourceDurationSecs);
  const startMs = Date.now();

  // Never start an encode that was already cancelled.
  if (opts?.signal?.aborted) {
    return {
      ok: false,
      exitCode: 130,
      durationMs: 0,
      outputSizeBytes: 0,
      ffmpegPid: 0,
      aborted: true,
      error: "Encode aborted before start",
    };
  }

  // execa with reject:false so we handle the exit code ourselves.
  // Output is consumed through the stream handlers below; execa does not buffer it.
  const child = execa(ffmpegBinary, finalArgs, {
    reject: false,
    stdout: "pipe",
    stderr: "pipe",
    buffer: false,
  });

  // Report the child PID synchronously so the caller can record it for
  // orphan-process cleanup (kill -9 recovery).
  if (opts?.onChildStart) {
    opts.onChildStart(child.pid ?? 0);
  }

  // Wire up abort signal → SIGTERM → SIGKILL (timer cleared when the child exits)
  let killTimer: NodeJS.Timeout | undefined;
  let exited = false;
  const abortHandler = () => {
    if (exited) return;
    try {
      child.kill("SIGTERM");
    } catch {
      // Process may already be gone — ignore
    }
    killTimer = setTimeout(() => {
      if (exited) return;
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }, opts?.killGraceMs ?? 5_000);
  };
  if (opts?.signal) {
    opts.signal.addEventListener("abort", abortHandler, { once: true });
  }

  // Stream stdout → progress parser
  const outDecoder = new StringDecoder("utf8");
  child.stdout.on("data", (chunk: Buffer) => {
    const frames = parser.feed(outDecoder.write(chunk));
    if (opts?.onProgress) {
      for (const frame of frames) {
        opts.onProgress(frame);
      }
    }
  });

  // Collect the last ~8 KB of stderr for error reporting
  const errDecoder = new StringDecoder("utf8");
  let stderrTail = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderrTail = (stderrTail + errDecoder.write(chunk)).slice(-STDERR_TAIL_BYTES);
  });

  let result: Awaited<typeof child>;
  const ffmpegPid = child.pid ?? 0;
  try {
    result = await child;
  } finally {
    exited = true;
    if (killTimer) clearTimeout(killTimer);
    if (opts?.signal) {
      opts.signal.removeEventListener("abort", abortHandler);
    }
  }

  const durationMs = Date.now() - startMs;
  // ffmpeg >= 7 exits 0 after "File ... already exists. Exiting." under -n; that is a failure.
  const refusedOverwrite = /already exists\.\s*Exiting/i.test(stderrTail);
  const exitCode = refusedOverwrite && (result.exitCode ?? 1) === 0 ? 1 : (result.exitCode ?? 1);
  const wasAborted = opts?.signal?.aborted ?? false;

  // Clean up .part file on abort or non-zero exit (only reached after the child has exited)
  if (wasAborted || exitCode !== 0) {
    try {
      await unlink(partFilePath);
    } catch {
      // File may not exist — ignore
    }
  }

  // Get output size if the file still exists
  let outputSizeBytes = 0;
  try {
    const s = await stat(partFilePath);
    outputSizeBytes = s.size;
  } catch {
    // File was deleted (abort/failure) or never created
  }

  const errorText =
    extractErrorLines(stderrTail) ||
    (result.failed ? (result.shortMessage ?? "Process failed") : "");

  return {
    ok: exitCode === 0 && !wasAborted,
    exitCode,
    durationMs,
    outputSizeBytes,
    ffmpegPid,
    ...(wasAborted ? { aborted: true } : {}),
    ...(errorText && (exitCode !== 0 || wasAborted) ? { error: errorText } : {}),
  };
}
