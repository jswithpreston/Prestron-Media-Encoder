/**
 * Best-effort journal rebuild from existing outputs.
 *
 * After a corrupt journal is quarantined (see createSqliteJournalStore) the
 * fresh journal knows nothing about finished work. Encoded files live in
 * `<dir>/Prestron-Encoded/<stem>.<ext>` next to their source `<dir>/<stem>.<ext>`,
 * so a "done" job row can be recreated for every output whose source can be
 * identified unambiguously by stem. Nothing is encoded, moved or deleted.
 */

import { readdir, stat } from "node:fs/promises";
import { dirname, extname, join, parse, resolve } from "node:path";
import type { JournalStore } from "./journalStore.js";
import { VIDEO_EXTENSIONS } from "../scanner/index.js";
import { AUDIO_EXTENSIONS } from "../media/extensions.js";

const ENCODED_DIR = "Prestron-Encoded";

export interface RebuiltJob {
  sourcePath: string;
  outputPath: string;
  outputSize: number;
}

export interface JournalRebuildResult {
  /** Batch created to hold the rebuilt rows (null in dry runs or when nothing matched). */
  batchId: string | null;
  rebuilt: RebuiltJob[];
  /** Outputs already tracked by a journal job for the same source. */
  alreadyTracked: string[];
  /** Outputs with no source, or several sources sharing the stem. */
  unmatched: { outputPath: string; reason: "no-source" | "ambiguous" }[];
}

export interface JournalRebuildOptions {
  /** Report what would be rebuilt without writing to the journal. */
  dryRun?: boolean;
  now?: number;
}

function isMediaFile(name: string): boolean {
  const ext = extname(name).toLowerCase();
  return VIDEO_EXTENSIONS.has(ext) || AUDIO_EXTENSIONS.has(ext);
}

async function findEncodedDirs(root: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith(".")) continue;
      const full = join(dir, e.name);
      if (e.name === ENCODED_DIR) out.push(full);
      else await walk(full);
    }
  };
  await walk(root);
  return out;
}

/**
 * Recreate "done" job rows for outputs under `rootPath`'s Prestron-Encoded
 * folders. Sources are matched by file stem in the folder above each
 * Prestron-Encoded directory; ambiguous or missing sources are reported, not guessed.
 */
export async function rebuildJournalFromOutputs(
  store: JournalStore,
  rootPath: string,
  options: JournalRebuildOptions = {},
): Promise<JournalRebuildResult> {
  const root = resolve(rootPath);
  const now = options.now ?? Date.now();
  const result: JournalRebuildResult = {
    batchId: null,
    rebuilt: [],
    alreadyTracked: [],
    unmatched: [],
  };

  for (const encodedDir of await findEncodedDirs(root)) {
    const parent = dirname(encodedDir);
    const sourcesByStem = new Map<string, string[]>();
    for (const e of await readdir(parent, { withFileTypes: true }).catch(() => [])) {
      if (!e.isFile() || !isMediaFile(e.name)) continue;
      const stem = parse(e.name).name;
      sourcesByStem.set(stem, [...(sourcesByStem.get(stem) ?? []), join(parent, e.name)]);
    }

    for (const e of await readdir(encodedDir, { withFileTypes: true }).catch(() => [])) {
      if (!e.isFile() || e.name.endsWith(".part") || !isMediaFile(e.name)) continue;
      const outputPath = join(encodedDir, e.name);
      const candidates = sourcesByStem.get(parse(e.name).name) ?? [];
      const [sourcePath, ...others] = candidates;
      if (sourcePath === undefined || others.length > 0) {
        result.unmatched.push({
          outputPath,
          reason: sourcePath === undefined ? "no-source" : "ambiguous",
        });
        continue;
      }
      if (store.findJobBySourcePath(sourcePath) !== undefined) {
        result.alreadyTracked.push(outputPath);
        continue;
      }
      let srcStat, outStat;
      try {
        [srcStat, outStat] = await Promise.all([stat(sourcePath), stat(outputPath)]);
      } catch {
        continue;
      }
      if (outStat.size === 0) continue;

      if (options.dryRun !== true) {
        result.batchId ??= store.createBatch({
          rootPath: root,
          createdAt: now,
          finishedAt: now,
          status: "done",
          optionsJson: JSON.stringify({ rebuiltFromOutputs: true }),
        }).id;
        store.createJob({
          batchId: result.batchId,
          sourcePath,
          sourceSize: srcStat.size,
          sourceMtimeMs: srcStat.mtimeMs,
          outputPath,
          state: "done",
          planJson: JSON.stringify({ rebuiltFromOutputs: true }),
          attempts: 0,
          finishedAt: now,
          outputSize: outStat.size,
        });
      }
      result.rebuilt.push({ sourcePath, outputPath, outputSize: outStat.size });
    }
  }
  return result;
}
