/**
 * `prestron scan [path]` — discover and list video files in a folder.
 */

import { Command } from "commander";
import { resolve } from "node:path";
import { scanDirectory } from "../core/scanner/index.js";
import { isMediaKind, MEDIA_KINDS, scanOptionsForKind, mediaNoun } from "./kinds.js";
import { ExitError, EXIT_USAGE } from "./errors.js";

function formatBytes(bytes: number): string {
  if (bytes >= 1_073_741_824) return `${(bytes / 1_073_741_824).toFixed(1)} GB`;
  if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(1)} MB`;
  if (bytes >= 1_024) return `${(bytes / 1_024).toFixed(1)} KB`;
  return `${String(bytes)} B`;
}

export function makeScanCommand(): Command {
  return new Command("scan")
    .argument("[path]", "Directory to scan", ".")
    .description("Scan a folder and list discovered video (or, with --kind music, audio) files")
    .option("--kind <kind>", `Media kind: ${MEDIA_KINDS.join("|")} (music scans audio files)`)
    .action(async (pathArg: string, opts: { kind?: string }) => {
      const dir = resolve(pathArg);
      if (opts.kind !== undefined && !isMediaKind(opts.kind)) {
        throw new ExitError(
          EXIT_USAGE,
          `Error: --kind must be one of ${MEDIA_KINDS.join(", ")}, got "${opts.kind}".`,
        );
      }
      const kind = opts.kind !== undefined && isMediaKind(opts.kind) ? opts.kind : null;
      const result = await scanDirectory(dir, scanOptionsForKind(kind));

      if (result.files.length === 0) {
        console.log(`No ${mediaNoun(kind)} files found in: ${dir}`);
        return;
      }

      let totalBytes = 0;
      for (const file of result.files) {
        const ep = file.episode
          ? ` [S${String(file.episode.season).padStart(2, "0")}E${String(file.episode.episode).padStart(2, "0")}]`
          : "";
        console.log(`  ${file.path}${ep}  (${formatBytes(file.sizeBytes)})`);
        totalBytes += file.sizeBytes;
      }

      console.log("");
      console.log(
        `Found ${String(result.files.length)} file(s)  •  total ${formatBytes(totalBytes)}`,
      );

      if (result.duplicates.length > 0) {
        console.log(
          `\nWarning: ${String(result.duplicates.length)} probable duplicate episode group(s):`,
        );
        for (const dup of result.duplicates) {
          console.log(`  [${dup.key}]`);
          for (const f of dup.files) {
            console.log(`    ${f.path}`);
          }
        }
      }

      if (result.ignoredCount > 0) {
        console.log(
          `Ignored: ${String(result.ignoredCount)} ${result.ignoredCount === 1 ? "directory" : "directories"} (Prestron-Encoded, samples, etc.)`,
        );
      }
      const sk = result.skipped;
      if (sk && (sk.nonVideoFiles > 0 || sk.unreadableDirs > 0 || sk.appleDouble > 0)) {
        console.log(
          `Skipped: ${String(sk.nonVideoFiles)} non-video file(s), ${String(sk.appleDouble)} AppleDouble, ${String(sk.unreadableDirs)} unreadable dir(s)`,
        );
      }
      if (result.symlinkCount > 0) {
        console.log(`Symlinks skipped: ${String(result.symlinkCount)}`);
      }
    });
}
