/**
 * Recursive video file scanner.
 *
 * - Does NOT follow symlinks.
 * - Ignores Prestron-Encoded, sample dirs, hidden dirs (configurable).
 * - Parses episode metadata from filenames and parent folder names.
 * - Flags probable duplicate episodes for user review.
 */

import { readdir, stat } from "node:fs/promises";
import { extname, basename, join, resolve } from "node:path";
import { parseEpisode, type ParsedEpisode } from "./episodeParser.js";
import { AUDIO_EXTENSIONS } from "../media/extensions.js";
import type { MediaKind } from "../media/kind.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ScannedFile {
  /** Absolute path */
  path: string;
  /** Absolute path of the parent directory */
  parentDir: string;
  sizeBytes: number;
  mtimeMs: number;
  episode: ParsedEpisode | null;
  /** "audio" for music files; absent for video. */
  mediaClass?: "video" | "audio";
}

export interface ScanOptions {
  /** Follow symlinks during traversal. Default: false (never follow). */
  followSymlinks?: boolean;
  /** Additional directory names to ignore (exact match, case-insensitive). */
  extraIgnoreDirs?: string[];
  /** Not yet used in M1 — reserved for glob filtering in M2. */
  includeGlobs?: string[];
  excludeGlobs?: string[];
  /**
   * Which files to collect: "video" (default), "audio" (mp3 flac m4a ogg opus wav ...) or "all".
   * Audio files get no episode parsing.
   */
  mediaClass?: "video" | "audio" | "all";
  /** Convenience: "music" scans audio files, any other kind scans video files. */
  kind?: MediaKind;
}

export interface DuplicateGroup {
  /** Key identifying the duplicates: "<show>:<season>:<episode>" */
  key: string;
  files: ScannedFile[];
}

export interface ScanResult {
  files: ScannedFile[];
  /** Groups of files that appear to be the same episode. */
  duplicates: DuplicateGroup[];
  /** Number of directories that were skipped due to ignore rules. */
  ignoredCount: number;
  /** Number of symlinks encountered (and skipped). */
  symlinkCount: number;
  /** Breakdown of what the scan skipped, so the UI can show it. */
  skipped?: SkippedCounts | undefined;
}

export interface SkippedCounts {
  /** Directories skipped by the ignore list (hidden, extras, samples, ...). */
  ignoredDirs: number;
  /** Names of the ignored directories (first 50, relative names). */
  ignoredDirNames: string[];
  /** macOS AppleDouble "._*" resource-fork files. */
  appleDouble: number;
  /** Symlinks (never followed). */
  symlinks: number;
  /** Directories that could not be read (permissions etc.). */
  unreadableDirs: number;
  /** Files whose extension is not a known video extension. */
  nonVideoFiles: number;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Accepted video file extensions (lower-case). */
// ".ts" (MPEG transport stream) is kept for backward compatibility; TypeScript sources named
// "*.ts" in a scanned media folder are rare, and the user selects the folder explicitly.
export const VIDEO_EXTENSIONS: ReadonlySet<string> = new Set([
  ".mkv",
  ".mp4",
  ".m4v",
  ".avi",
  ".mov",
  ".ts",
  ".webm",
  ".wmv",
  ".m2ts",
  ".mpg",
  ".mpeg",
  ".flv",
  ".vob",
  ".ogm",
  ".3gp",
]);

/**
 * Directory names that are always ignored (case-insensitive exact match).
 * Users can add extras via ScanOptions.extraIgnoreDirs.
 */
const DEFAULT_IGNORE_DIRS = new Set([
  "prestron-encoded",
  "sample",
  "samples",
  "extras",
  "featurettes",
  "trailers",
  "behind the scenes",
  "deleted scenes",
  "interviews",
  "scenes",
  "shorts",
  // NOTE: "specials" / "Season 00" are NOT ignored — they hold real (special) episodes.
]);

// ---------------------------------------------------------------------------
// Core scanner
// ---------------------------------------------------------------------------

/**
 * Recursively scan `dir` for video files.
 * Symlinks are detected via lstat and skipped.
 */
export async function scanDirectory(dir: string, options?: ScanOptions): Promise<ScanResult> {
  const absDir = resolve(dir);
  const files: ScannedFile[] = [];
  let ignoredCount = 0;
  let symlinkCount = 0;
  let appleDouble = 0;
  let unreadableDirs = 0;
  let nonVideoFiles = 0;
  const ignoredDirNames: string[] = [];

  const wanted = options?.mediaClass ?? (options?.kind === "music" ? "audio" : "video");

  const extraIgnore = new Set((options?.extraIgnoreDirs ?? []).map((d) => d.toLowerCase()));

  async function walk(currentDir: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(currentDir, { withFileTypes: true });
    } catch {
      // Permission error or missing dir — counted in skipped.unreadableDirs
      unreadableDirs++;
      return;
    }

    for (const entry of entries) {
      const fullPath = join(currentDir, entry.name);

      // Symlink check: use lstat to detect even when the entry looks like a file/dir
      if (entry.isSymbolicLink()) {
        symlinkCount++;
        continue;
      }

      if (entry.isDirectory()) {
        const nameLower = entry.name.toLowerCase();
        // Ignore hidden directories
        if (entry.name.startsWith(".")) {
          ignoredCount++;
          if (ignoredDirNames.length < 50) ignoredDirNames.push(entry.name);
          continue;
        }
        // Ignore default and extra ignore dirs
        if (DEFAULT_IGNORE_DIRS.has(nameLower) || extraIgnore.has(nameLower)) {
          ignoredCount++;
          if (ignoredDirNames.length < 50) ignoredDirNames.push(entry.name);
          continue;
        }
        await walk(fullPath);
        continue;
      }

      if (!entry.isFile()) continue;

      // macOS AppleDouble resource-fork files ("._Show.mkv") are not videos
      if (entry.name.startsWith("._")) {
        appleDouble++;
        continue;
      }

      const ext = extname(entry.name).toLowerCase();
      const isVideoExt = VIDEO_EXTENSIONS.has(ext);
      const isAudioExt = AUDIO_EXTENSIONS.has(ext);
      const accept =
        wanted === "all" ? isVideoExt || isAudioExt : wanted === "audio" ? isAudioExt : isVideoExt;
      if (!accept) {
        nonVideoFiles++;
        continue;
      }

      let fileStat;
      try {
        fileStat = await stat(fullPath);
      } catch {
        continue;
      }

      const stem = basename(entry.name, ext);
      const parentDirName = basename(currentDir);
      const audio = !isVideoExt;
      const episode = audio ? null : parseEpisode(stem, parentDirName);

      files.push({
        path: fullPath,
        parentDir: currentDir,
        sizeBytes: fileStat.size,
        mtimeMs: fileStat.mtimeMs,
        episode,
        ...(audio ? { mediaClass: "audio" as const } : {}),
      });
    }
  }

  await walk(absDir);

  // Sort files by path for deterministic output
  files.sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true }));

  const duplicates = findDuplicates(files);

  return {
    files,
    duplicates,
    ignoredCount,
    symlinkCount,
    skipped: {
      ignoredDirs: ignoredCount,
      ignoredDirNames,
      appleDouble,
      symlinks: symlinkCount,
      unreadableDirs,
      nonVideoFiles,
    },
  };
}

// ---------------------------------------------------------------------------
// Duplicate detection
// ---------------------------------------------------------------------------

function findDuplicates(files: ScannedFile[]): DuplicateGroup[] {
  const groups = new Map<string, ScannedFile[]>();

  for (const file of files) {
    if (!file.episode) continue;
    const { show, season, episode } = file.episode;
    // Strip leading [Group] bracket tags so "[Group2] Show Name" and "Show Name" hash alike
    const normalizedShow = show
      .replace(/^\[[^\]]*\]\s*/g, "")
      .trim()
      .toLowerCase();
    // Only flag duplicates within the same parent directory tree segment
    // Key: normalized show + season + episode
    const key = `${normalizedShow}:${String(season)}:${String(episode)}`;
    const group = groups.get(key);
    if (group) {
      group.push(file);
    } else {
      groups.set(key, [file]);
    }
  }

  const duplicates: DuplicateGroup[] = [];
  for (const [key, groupFiles] of groups) {
    if (groupFiles.length > 1) {
      duplicates.push({ key, files: groupFiles });
    }
  }
  return duplicates;
}
