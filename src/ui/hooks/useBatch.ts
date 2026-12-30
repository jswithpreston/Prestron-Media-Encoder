/**
 * useBatch — orchestrates scan → probe → plan → encode → verify → promote.
 *
 * This hook bridges the core library and the Ink UI. It drives the entire
 * encode pipeline and surfaces state for the UI to render.
 *
 * Design principles:
 * - No business logic here — delegates entirely to src/core.
 * - All state updates use React state so Ink re-renders automatically.
 * - AbortController per encode so individual files can be cancelled.
 * - The hook itself is the single source of truth for what's happening;
 *   screens just read from it and call action callbacks.
 */

import { useState, useCallback, useRef } from "react";
import { dirname } from "node:path";
import { scanDirectory } from "../../core/scanner/index.js";
import type { ParsedEpisode } from "../../core/scanner/episodeParser.js";
import { type MediaInfo } from "../../core/probe/index.js";
import { probeBatch } from "../../core/probe/batchProbe.js";
import { type EncodePlan } from "../../core/policy/planBuilder.js";
import { openJournalStore } from "../../core/jobs/journalDb.js";
import { scanOptionsForKind } from "../../cli/kinds.js";
import type { AudioChoice } from "../../cli/config.js";
import type { MediaKind } from "../../core/media/kind.js";
import type { ProfileName } from "../../core/policy/profiles.js";
import type { EncodeProgress } from "../../core/ffmpeg/progressParser.js";
import type { FfmpegCapabilities } from "../../core/ffmpeg/capabilities.js";
import { execaRunner } from "../../platform/execaRunner.js";
import { setResumeHint } from "../../platform/signals.js";
import { DEFAULT_OPTIONS, type NormalizedOptions } from "../../cli/batchOptions.js";
import {
  buildFilePlan,
  checkDiskPerOutputDir,
  disambiguateRunFiles,
  openBatchSession,
  runBatch,
  type RunFile,
  type BatchRunSummary,
} from "../../cli/batchRunner.js";
import { inspectResume } from "../../cli/resume.js";
import { ExitError } from "../../cli/errors.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type BatchPhase = "idle" | "scanning" | "probing" | "ready" | "encoding" | "done" | "error";

export type FilePhase = "pending" | "encoding" | "verifying" | "done" | "failed" | "skipped";

export interface BatchFile {
  path: string;
  sourceSizeBytes: number;
  sourceMtimeMs: number;
  mediaInfo: MediaInfo | null;
  /** Parsed episode info from the scanner (used for naming). */
  episode: ParsedEpisode | null;
  plan: EncodePlan | null;
  phase: FilePhase;
  progress: EncodeProgress | null;
  outputSizeBytes: number | null;
  error: string | null;
}

export interface BatchState {
  phase: BatchPhase;
  /** Root directory being encoded. */
  rootDir: string;
  files: BatchFile[];
  /** Index into files[] of the file currently being encoded (-1 if none). */
  activeFileIndex: number;
  error: string | null;
  /** Whether a recoverable previous batch was detected. */
  hasUnfinishedBatch: boolean;
  /** Recovery log messages from startup. */
  recoveryMessages: string[];
  /** Progress during ffprobe scanning/probing phase. */
  probeProgress?: { probed: number; total: number } | null | undefined;
}

export interface BatchOptions {
  kind?: MediaKind | null | undefined;
  /** Audio recipe override (e.g. remembered for the folder); null = kind/config decides. */
  audio?: AudioChoice | null | undefined;
  profile?: ProfileName | undefined;
  crfOverride?: number | undefined;
  presetOverride?: string | undefined;
  force?: boolean | undefined;
  overwrite?: boolean | undefined;
  brandingEnabled?: boolean | undefined;
  ffmpegPath?: string | undefined;
  ffprobePath?: string | undefined;
  mouseEnabled?: boolean | undefined;
  /** Kind option ids chosen in the picker (see KIND_PRESETS[kind].options). */
  kindOptions?: readonly string[] | undefined;
}

export interface UseBatchReturn {
  state: BatchState;
  /** Scan rootDir and probe all files (read-only: no recovery, no lock). */
  /** Scan + probe. `kind` overrides the configured kind for choosing video vs audio files. */
  startScan: (rootDir: string, kind?: MediaKind | null) => Promise<BatchFile[]>;
  /** (Re)build plans for all files. `overrides` lets callers apply settings not yet re-rendered. */
  applyProfile: (
    profile: ProfileName,
    caps: FfmpegCapabilities,
    overrides?: Partial<BatchOptions>,
  ) => void;
  /**
   * Encode the files at the given indices. Resolves with the FINAL file states
   * (not a stale closure). Rejects with an Error if the run could not start.
   */
  startEncoding: (selectedIndices: number[], caps: FfmpegCapabilities) => Promise<BatchFile[]>;
  /** Abort the current encode and wait for it to wind down. */
  abort: () => Promise<void>;
  /** Reset to idle state. */
  reset: () => void;
  /** Summary of the last finished run, if any. */
  lastSummary: () => BatchRunSummary | null;
}

function toNormalized(o: BatchOptions, profileOverride?: ProfileName): NormalizedOptions {
  const profile = profileOverride ?? o.profile ?? DEFAULT_OPTIONS.profile;
  return {
    profile,
    crf: o.crfOverride ?? null,
    preset: o.presetOverride ?? null,
    force: o.force ?? false,
    overwrite: o.overwrite ?? false,
    namingTemplate: null,
    branding: o.brandingEnabled !== false,
    kind: o.kind ?? null,
    audio: o.audio ?? null,
    resumable: null,
    options: o.kind ? [...(o.kindOptions ?? [])] : [],
  };
}

// ---------------------------------------------------------------------------
// Initial state
// ---------------------------------------------------------------------------

const INITIAL_STATE: BatchState = {
  phase: "idle",
  rootDir: "",
  files: [],
  activeFileIndex: -1,
  error: null,
  hasUnfinishedBatch: false,
  recoveryMessages: [],
};

// ---------------------------------------------------------------------------
// Hook
// ---------------------------------------------------------------------------

export function useBatch(options: BatchOptions = {}): UseBatchReturn {
  const [state, setState] = useState<BatchState>(INITIAL_STATE);
  const abortRef = useRef<AbortController | null>(null);
  const runRef = useRef<Promise<unknown> | null>(null);
  const summaryRef = useRef<BatchRunSummary | null>(null);
  const optionsRef = useRef<BatchOptions>(options);
  optionsRef.current = options;
  /** Source of truth for files; React state mirrors it. Avoids stale closures. */
  const filesRef = useRef<BatchFile[]>([]);
  const rootRef = useRef<string>("");

  const setFiles = useCallback(
    (update: (files: BatchFile[]) => BatchFile[], extra?: Partial<BatchState>) => {
      filesRef.current = update(filesRef.current);
      const next = filesRef.current;
      setState((s) => ({ ...s, ...extra, files: next }));
    },
    [],
  );

  const patchFile = useCallback(
    (idx: number, patch: Partial<BatchFile>, extra?: Partial<BatchState>) => {
      setFiles((files) => files.map((f, i) => (i === idx ? { ...f, ...patch } : f)), extra);
    },
    [setFiles],
  );

  const reset = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    filesRef.current = [];
    setState(INITIAL_STATE);
  }, []);

  // -------------------------------------------------------------------------
  // startScan — READ ONLY. Never runs recovery or takes the lock.
  // -------------------------------------------------------------------------

  const startScan = useCallback(
    async (rootDir: string, kindOverride?: MediaKind | null): Promise<BatchFile[]> => {
      rootRef.current = rootDir;
      filesRef.current = [];
      setState((s) => ({
        ...s,
        phase: "scanning",
        rootDir,
        files: [],
        error: null,
      }));

      try {
        let hasUnfinishedBatch = false;
        const recoveryMessages: string[] = [];
        const inspectStore = openJournalStore();
        try {
          const info = await inspectResume(inspectStore, rootDir);
          hasUnfinishedBatch = inspectStore.getActiveBatch(rootDir) !== undefined;
          for (const w of inspectStore.warnings ?? [])
            recoveryMessages.push(`Journal warning: ${w}`);
          if (info.wouldRequeue.length > 0) {
            recoveryMessages.push(
              `${String(info.wouldRequeue.length)} unfinished job(s) from a previous run — use /resume to continue`,
            );
          }
        } finally {
          inspectStore.close();
        }

        setState((s) => ({
          ...s,
          phase: "probing",
          hasUnfinishedBatch,
          recoveryMessages,
        }));

        const scanKind =
          kindOverride === undefined ? (optionsRef.current.kind ?? null) : kindOverride;
        let scanResult = await scanDirectory(rootDir, scanOptionsForKind(scanKind));
        // No kind chosen yet and no video files: a music folder, so look for audio files instead.
        if (scanKind === null && scanResult.files.length === 0) {
          const audioScan = await scanDirectory(rootDir, scanOptionsForKind("music"));
          if (audioScan.files.length > 0) scanResult = audioScan;
        }

        const ffprobeBinary = optionsRef.current.ffprobePath ?? "ffprobe";
        const store = openJournalStore();
        let probeItems;
        try {
          probeItems = await probeBatch(scanResult.files, execaRunner, {
            journalStore: store,
            concurrency: 4,
            ffprobeBinary,
            timeoutMs: 30_000,
            onProgress: (probed, total) => {
              setState((s) => ({
                ...s,
                probeProgress: { probed, total },
              }));
            },
          });
        } finally {
          store.close();
        }

        const batchFiles: BatchFile[] = probeItems.map((item) => ({
          path: item.scannedFile.path,
          sourceSizeBytes: item.scannedFile.sizeBytes,
          sourceMtimeMs: item.scannedFile.mtimeMs,
          mediaInfo: item.mediaInfo ?? null,
          episode: item.scannedFile.episode,
          plan: null,
          phase: item.mediaInfo ? "pending" : "failed",
          progress: null,
          outputSizeBytes: null,
          error: item.mediaInfo ? null : (item.error ?? "Probe failed"),
        }));

        setFiles(() => batchFiles, { phase: "ready", probeProgress: null });
        return batchFiles;
      } catch (err) {
        setState((s) => ({
          ...s,
          phase: "error",
          error: err instanceof Error ? err.message : String(err),
        }));
        return [];
      }
    },
    [setFiles],
  );

  // -------------------------------------------------------------------------
  // applyProfile
  // -------------------------------------------------------------------------

  const applyProfile = useCallback(
    (profile: ProfileName, caps: FfmpegCapabilities, overrides?: Partial<BatchOptions>) => {
      const opts = toNormalized({ ...optionsRef.current, ...overrides }, profile);
      setFiles((files) => {
        const planned = files.map((f) => {
          if (!f.mediaInfo) return f;
          try {
            const plan = buildFilePlan(
              { path: f.path, parentDir: dirname(f.path), episode: f.episode },
              f.mediaInfo,
              caps,
              opts,
            );
            return { ...f, plan, error: null };
          } catch (err) {
            return {
              ...f,
              plan: null,
              phase: "failed" as const,
              error: err instanceof Error ? err.message : String(err),
            };
          }
        });
        // Unique output names across the whole batch.
        const withPlan = planned.filter((f) => f.plan !== null);
        const unique = disambiguateRunFiles(
          withPlan.flatMap((f) => (f.plan ? [{ plan: f.plan }] : [])),
        );
        let k = 0;
        return planned.map((f) => {
          if (f.plan === null) return f;
          const plan = unique[k++]?.plan ?? f.plan;
          return { ...f, plan };
        });
      });
    },
    [setFiles],
  );

  // -------------------------------------------------------------------------
  // startEncoding — shared runner (lock -> recovery -> batch -> run)
  // -------------------------------------------------------------------------

  const startEncoding = useCallback(
    async (selectedIndices: number[], caps: FfmpegCapabilities): Promise<BatchFile[]> => {
      const rootDir = rootRef.current || state.rootDir;
      const controller = new AbortController();
      abortRef.current = controller;
      summaryRef.current = null;

      const o = optionsRef.current;
      const ffmpegPath = o.ffmpegPath ?? "ffmpeg";
      const ffprobePath = o.ffprobePath ?? "ffprobe";

      // Selected files that have a plan and probe data.
      const indexMap: number[] = [];
      const runFiles: RunFile[] = [];
      for (const idx of selectedIndices) {
        const f = filesRef.current[idx];
        if (!f?.plan || !f.mediaInfo) continue;
        indexMap.push(idx);
        runFiles.push({
          plan: f.plan,
          mediaInfo: f.mediaInfo,
          sourceSizeBytes: f.sourceSizeBytes,
          sourceMtimeMs: f.sourceMtimeMs,
        });
      }

      setState((s) => ({ ...s, phase: "encoding", error: null }));

      const store = openJournalStore();
      let release: (() => void) | null = null;
      let resolveRun: () => void = () => undefined;
      runRef.current = new Promise<void>((res) => {
        resolveRun = res;
      });
      try {
        const options = toNormalized(o);
        let session;
        try {
          session = await openBatchSession({ store, rootDir, options });
        } catch (err) {
          throw err instanceof ExitError ? new Error(err.message.replace(/^Error: /, "")) : err;
        }
        release = session.release;
        setResumeHint(rootDir);

        const recMsgs: string[] = [
          ...session.recovery.jobsExhausted.map((p) => `Failed, retries exhausted: ${p}`),
          ...session.recovery.pidsStillRunning.map(
            (pid) => `ffmpeg PID ${String(pid)} from a previous run is still running`,
          ),
          ...session.recovery.stalePartFilesRemoved.map((p) => `Removed stale .part: ${p}`),
          ...session.recovery.jobsRequeued.map((p) => `Re-queued: ${p}`),
        ];
        if (recMsgs.length > 0) {
          setState((s) => ({ ...s, recoveryMessages: recMsgs }));
        }

        const disk = await checkDiskPerOutputDir(runFiles, options.resumable);
        if (!disk.ok) throw new Error(disk.failure ?? "Insufficient disk space");

        const summary = await runBatch({
          store,
          batch: session.batch,
          files: runFiles,
          caps,
          ffmpegPath,
          ffprobePath,
          overwrite: options.overwrite,
          controller,
          runner: execaRunner,
          verifiablePartials: session.recovery.verifiablePartials,
          resumable: options.resumable,
          events: {
            onFileStart: (i) => {
              const idx = indexMap[i];
              if (idx !== undefined) {
                patchFile(
                  idx,
                  { phase: "encoding", progress: null, error: null },
                  { activeFileIndex: idx },
                );
              }
            },
            onPhase: (i, phase) => {
              const idx = indexMap[i];
              if (idx !== undefined) patchFile(idx, { phase });
            },
            onProgress: (i, p) => {
              const idx = indexMap[i];
              if (idx !== undefined) patchFile(idx, { progress: p });
            },
            onFileEnd: (i, r) => {
              const idx = indexMap[i];
              if (idx === undefined) return;
              patchFile(idx, {
                phase: r.status === "interrupted" ? "pending" : r.status,
                outputSizeBytes: r.outputSizeBytes,
                error: r.status === "failed" ? (r.error ?? "Encode failed") : null,
                progress: null,
              });
            },
          },
        });
        summaryRef.current = summary;
        setState((s) => ({ ...s, phase: "done", activeFileIndex: -1 }));
        return filesRef.current;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        setState((s) => ({ ...s, phase: "ready", activeFileIndex: -1, error: message }));
        throw err instanceof Error ? err : new Error(message);
      } finally {
        release?.();
        store.close();
        setResumeHint(null);
        abortRef.current = null;
        resolveRun();
        runRef.current = null;
      }
    },
    [state.rootDir, patchFile],
  );

  // -------------------------------------------------------------------------
  // abort — signals the run and waits for ffmpeg + journal to settle
  // -------------------------------------------------------------------------

  const abort = useCallback(async (): Promise<void> => {
    abortRef.current?.abort();
    const run = runRef.current;
    if (run) await run;
  }, []);

  const lastSummary = useCallback(() => summaryRef.current, []);

  return { state, startScan, applyProfile, startEncoding, abort, reset, lastSummary };
}
