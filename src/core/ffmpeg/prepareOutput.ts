/**
 * Output preparation — makes sure the output directory exists and that a stale
 * `.part` file from a previous (crashed/aborted) run does not make ffmpeg's `-n`
 * exit immediately with "File ... already exists".
 */

import { mkdir, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import type { EncodePlan } from "../policy/planBuilder.js";

export interface PrepareOutputFs {
  mkdir(path: string, opts: { recursive: true }): Promise<unknown>;
  unlink(path: string): Promise<void>;
}

const defaultFs: PrepareOutputFs = { mkdir, unlink };

/**
 * Create the output directory and remove any stale `.part` file.
 * Returns true when a stale part file was removed.
 */
export async function prepareOutput(
  plan: Pick<EncodePlan, "partFile">,
  fs: PrepareOutputFs = defaultFs,
): Promise<boolean> {
  await fs.mkdir(dirname(plan.partFile), { recursive: true });
  try {
    await fs.unlink(plan.partFile);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}
