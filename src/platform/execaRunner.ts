/**
 * Shared ProcessRunner backed by execa.
 *
 * One implementation used by the CLI, the TUI and capability detection so the
 * behaviour (no shell, never rejects on non-zero exit, bounded runtime) is
 * identical everywhere.
 */

import { execa } from "execa";
import type { ProcessRunner } from "../core/ffmpeg/capabilities.js";

/** Short probes (`ffmpeg -version`, `-encoders`, ...). */
export const SHORT_TIMEOUT_MS = 30_000;
/** Long-running helpers such as the decode test in verify. */
export const DEFAULT_TIMEOUT_MS = 30 * 60_000;

export function createExecaRunner(timeoutMs: number = DEFAULT_TIMEOUT_MS): ProcessRunner {
  return {
    async run(binary, args, options) {
      const timeout = options?.timeoutMs ?? timeoutMs;
      const result = await execa(binary, args, {
        reject: false,
        timeout,
        ...(options?.signal ? { cancelSignal: options.signal } : {}),
      });
      if (result.timedOut) {
        throw Object.assign(new Error(`${binary}: timed out after ${String(timeout)} ms`), {
          code: "ETIMEDOUT",
        });
      }
      if (result.exitCode === undefined) {
        throw Object.assign(new Error(`${binary}: command not found`), { code: "ENOENT" });
      }
      return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode };
    },
  };
}

/** Default runner (30 min ceiling; probe callers pass their own shorter timeout). */
export const execaRunner: ProcessRunner = createExecaRunner();

/** Runner for quick capability probes. */
export const shortExecaRunner: ProcessRunner = createExecaRunner(SHORT_TIMEOUT_MS);
