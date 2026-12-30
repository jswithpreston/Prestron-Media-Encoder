/**
 * Lazily detects and caches FFmpeg capabilities for CLI commands.
 * Throws ExitError(3) if FFmpeg is missing or incompatible.
 */

import {
  detectCapabilities,
  FfmpegNotFoundError,
  FfmpegVersionError,
  FfmpegMissingLibx265Error,
  EXIT_CODE_FFMPEG,
  type FfmpegCapabilities,
} from "../core/ffmpeg/capabilities.js";
import { shortExecaRunner } from "../platform/execaRunner.js";
import { resolveBinaries } from "./binaries.js";
import { ExitError } from "./errors.js";

let cached: FfmpegCapabilities | null = null;

export async function getCapabilities(
  ffmpegPath: string = resolveBinaries().ffmpegPath,
): Promise<FfmpegCapabilities> {
  if (cached) return cached;
  try {
    cached = await detectCapabilities(shortExecaRunner, ffmpegPath);
    return cached;
  } catch (err) {
    if (
      err instanceof FfmpegNotFoundError ||
      err instanceof FfmpegVersionError ||
      err instanceof FfmpegMissingLibx265Error
    ) {
      throw new ExitError(EXIT_CODE_FFMPEG, err.message);
    }
    throw err;
  }
}

/** @internal tests */
export function _resetCapabilitiesCache(): void {
  cached = null;
}
