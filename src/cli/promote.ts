/**
 * Durable promotion of a verified .part file: fsync file, atomic rename,
 * fsync the containing directory.
 */

import { rename, open } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname } from "node:path";

export async function promoteFile(partFile: string, outputFile: string): Promise<void> {
  const partFh = await open(partFile, "r");
  try {
    await partFh.sync();
  } finally {
    await partFh.close();
  }

  await rename(partFile, outputFile);

  // Directory fsync is best-effort durability; never fail the encode over it.
  try {
    const dirFh = await open(dirname(outputFile), "r", constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      await dirFh.sync();
    } finally {
      await dirFh.close();
    }
  } catch {
    /* best effort */
  }
}
