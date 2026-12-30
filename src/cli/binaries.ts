/**
 * Single resolver for ffmpeg / ffprobe binary paths.
 * Precedence everywhere: explicit flag > environment variable > config [binaries] > default.
 */

import type { Command } from "commander";
import { getActiveConfig, type PrestronConfig } from "./config.js";

export interface Binaries {
  ffmpegPath: string;
  ffprobePath: string;
}

export interface BinaryFlags {
  ffmpegPath?: string | undefined;
  ffprobePath?: string | undefined;
}

export function resolveBinaries(
  flags: BinaryFlags = {},
  env: Record<string, string | undefined> = process.env,
  cfg: PrestronConfig = getActiveConfig(),
): Binaries {
  const pick = (
    flag: string | undefined,
    envName: string,
    fromConfig: string | undefined,
    dflt: string,
  ): string => {
    if (flag !== undefined && flag !== "") return flag;
    const e = env[envName];
    if (e !== undefined && e !== "") return e;
    if (fromConfig !== undefined && fromConfig !== "") return fromConfig;
    return dflt;
  };
  return {
    ffmpegPath: pick(flags.ffmpegPath, "PRESTRON_FFMPEG", cfg.binaries?.ffmpeg, "ffmpeg"),
    ffprobePath: pick(flags.ffprobePath, "PRESTRON_FFPROBE", cfg.binaries?.ffprobe, "ffprobe"),
  };
}

/** Resolve binaries from a commander command, honouring flags on the program too. */
export function binariesFromCommand(cmd: Command): Binaries {
  const o = cmd.optsWithGlobals<BinaryFlags>();
  return resolveBinaries({ ffmpegPath: o.ffmpegPath, ffprobePath: o.ffprobePath });
}
