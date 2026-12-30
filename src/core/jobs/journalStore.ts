/**
 * JournalStore — abstract interface for the job journal backend.
 *
 * Keeping the interface separate from the SQLite implementation means:
 * - Tests can use an in-memory fake without touching the filesystem.
 * - A future backend (e.g. JSON file, cloud store) can be swapped in
 *   by implementing this interface and passing it to the batch runner.
 */

import type { MediaInfo } from "../probe/index.js";

export type JobState =
  "pending" | "encoding" | "verifying" | "done" | "failed" | "skipped" | "interrupted";

export type BatchStatus = "active" | "done" | "failed" | "partial";

export interface Batch {
  id: string;
  rootPath: string;
  createdAt: number; // unix ms
  finishedAt?: number;
  status: BatchStatus;
  optionsJson: string;
}

export interface Job {
  id: string;
  batchId: string;
  sourcePath: string;
  sourceSize: number;
  sourceMtimeMs: number;
  outputPath: string;
  state: JobState;
  planJson: string;
  attempts: number;
  error?: string;
  startedAt?: number;
  finishedAt?: number;
  outputSize?: number;
  /** PID of the ffmpeg child process while this job is encoding (set at runtime). */
  ffmpegPid?: number;
  /** Process start time token recorded with ffmpegPid (guards against PID reuse). */
  ffmpegPidStart?: string;
  /** Last reported encode progress, 0-100. */
  progressPct?: number;
  /** Unix ms of the last progress update. */
  lastProgressAt?: number;
}

/** State of one video segment of a resumable job. `verified` = encoded, checked and renamed. */
export type SegmentState = "pending" | "encoding" | "verified" | "failed";

export interface JobSegment {
  jobId: string;
  /** 0-based position in the job's segment plan. */
  idx: number;
  /** Inclusive start, seconds relative to the source container start. */
  startSecs: number;
  /** Exclusive end; for the last segment, the source duration. */
  endSecs: number;
  state: SegmentState;
  /** Final path of the verified segment file (the temporary file is `${partPath}.part`). */
  partPath: string;
  sizeBytes?: number;
  /** Hash of the encode settings and source identity the plan was made for. */
  fingerprint: string;
  /** Unix ms when the current/last encode of this segment started. */
  startedAt?: number;
  /** Unix ms of the last state change. */
  updatedAt: number;
}

export type NewJobSegment = Pick<
  JobSegment,
  "idx" | "startSecs" | "endSecs" | "partPath" | "fingerprint"
>;

export interface EncodeHistoryRecord {
  id?: string;
  sourcePath: string;
  sourceSizeBytes: number;
  outputSizeBytes: number;
  sourceCodec: string;
  targetCodec: string;
  profileName: string;
  crf: number;
  preset: string;
  bpp: number;
  durationSecs: number;
  encodeDurationMs: number;
  compressionRatio: number; // outputSizeBytes / sourceSizeBytes
  videoCompressionRatio: number; // (outputSizeBytes - nonVideo) / (sourceSizeBytes - nonVideo)
  timestamp: number;
}

export interface JournalStore {
  /** Create a new batch record. Returns the created batch with generated id. */
  createBatch(batch: Omit<Batch, "id">): Batch;

  /** Fetch a batch by id. Returns undefined if not found. */
  getBatch(id: string): Batch | undefined;

  /**
   * Fetch the most recent batch with status 'active' for the given root path.
   * Returns undefined if no active batch exists.
   */
  getActiveBatch(rootPath: string): Batch | undefined;

  /** Update mutable batch fields. */
  updateBatch(id: string, updates: Partial<Pick<Batch, "status" | "finishedAt">>): void;

  /**
   * Rewrite a batch's options_json (e.g. when resuming with changed options).
   * State-guarded: only applies while the batch status is 'active'; returns
   * true if the row was updated, false if the batch is missing or not active.
   */
  updateBatchOptions(batchId: string, optionsJson: string): boolean;

  /** Create a new job record. Returns the created job with generated id. */
  createJob(job: Omit<Job, "id">): Job;

  /** Fetch a job by id. Returns undefined if not found. */
  getJob(id: string): Job | undefined;

  /** Fetch all jobs belonging to a batch, ordered by rowid. */
  getJobsForBatch(batchId: string): Job[];

  /** Fetch all jobs associated with a given root path across all batches. */
  getJobsForRoot(rootPath: string): Job[];

  /** Find the most recent job record for a given source file path. */
  findJobBySourcePath(sourcePath: string): Job | undefined;

  /**
   * Reset an interrupted, crashed, failed or missing-output job back to pending.
   * State-guarded: a no-op unless the job is failed/interrupted/encoding/verifying/done.
   * Increments attempts and clears error, started_at, finished_at, output_size,
   * ffmpeg_pid and progress.
   */
  resetJobToPending(id: string): void;

  /**
   * Delete a job row (used by `prestron clean` for rows whose source is gone).
   * Refuses jobs in encoding/verifying. Returns true when a row was removed.
   * Optional capability.
   */
  deleteJob?(id: string): boolean;

  /** Every batch recorded for a root path, oldest first. Optional capability. */
  getBatchesForRoot?(rootPath: string): Batch[];

  /**
   * Delete a batch only when it has no jobs at all (used by `prestron clean` after it
   * removes stale rows). The "no jobs" check and the delete are one statement, so a
   * batch that still has jobs (e.g. an active batch mid-encode) is never removed.
   * Returns true when a row was removed. Optional capability.
   */
  deleteBatchIfEmpty?(id: string): boolean;

  /** Persist encode progress for resume/ETA display. Optional capability. */
  updateJobProgress?(id: string, progressPct: number, at?: number): void;

  /** Non-fatal problems detected while opening the store (e.g. WAL unavailable). */
  readonly warnings?: readonly string[];

  /**
   * Atomically transition a job's state.
   *
   * Reads the current state inside a transaction; if it does not equal `from`,
   * throws a StateTransitionError. If it matches, applies the new state and
   * any provided updates in a single commit.
   *
   * This ensures a crash between "before" and "after" state writes leaves the DB
   * in a consistent pre- or post-state, never mid-transition.
   */
  transitionJobState(
    id: string,
    from: JobState,
    to: JobState,
    updates?: Partial<
      Pick<Job, "error" | "startedAt" | "finishedAt" | "outputSize" | "attempts" | "ffmpegPid">
    >,
  ): void;

  // --- Segment checkpoints (resumable jobs) ---------------------------------

  /**
   * Store the segment plan of a job (all rows start 'pending'). Refuses to replace an
   * existing plan: throws if the job already has segments (delete them first).
   */
  createJobSegments(jobId: string, segments: NewJobSegment[]): JobSegment[];

  /** Segments of a job ordered by idx (empty when the job is not segmented). */
  getJobSegments(jobId: string): JobSegment[];

  /**
   * Atomically move one segment from `from` to `to`. Throws SegmentStateError when the
   * segment is missing or not in `from`. `sizeBytes` is stored when given; entering
   * 'encoding' records startedAt.
   */
  transitionSegmentState(
    jobId: string,
    idx: number,
    from: SegmentState,
    to: SegmentState,
    updates?: { sizeBytes?: number },
  ): void;

  /** Reset 'encoding' and 'failed' segments of a job to 'pending'. Returns rows changed. */
  resetActiveSegments(jobId: string): number;

  /** Drop a job's segment plan. Returns rows deleted. */
  deleteJobSegments(jobId: string): number;

  /**
   * Run a raw PRAGMA query and return the result value.
   * Used in tests to verify WAL mode and synchronous=FULL are applied.
   * @internal exposed for testing only
   */
  pragma(name: string): unknown;

  /** Retrieve a cached MediaInfo probe result if path, size, and mtime match. */
  getCachedProbe(path: string, sizeBytes: number, mtimeMs: number): MediaInfo | null;

  /** Cache a MediaInfo probe result for a file. */
  cacheProbe(mediaInfo: MediaInfo, mtimeMs: number): void;

  /** Record a completed encode result in the empirical history table. */
  recordEncodeHistory(record: EncodeHistoryRecord): void;

  /** Query historical encode records matching a codec family, bpp bucket, and profile. */
  getEncodeHistory(
    sourceCodec?: string,
    profileName?: string,
    limit?: number,
  ): EncodeHistoryRecord[];

  /** Close the underlying database connection. */
  close(): void;
}

/** Thrown when transitionJobState finds the current state does not match `from`. */
export class StateTransitionError extends Error {
  constructor(
    public readonly jobId: string,
    public readonly expectedState: JobState,
    public readonly actualState: JobState,
  ) {
    super(`Job ${jobId}: expected state '${expectedState}' but found '${actualState}'`);
    this.name = "StateTransitionError";
  }
}

/** Thrown when transitionSegmentState finds the segment missing or not in `from`. */
export class SegmentStateError extends Error {
  constructor(
    public readonly jobId: string,
    public readonly idx: number,
    public readonly expectedState: SegmentState,
    public readonly actualState: SegmentState | "missing",
  ) {
    super(
      `Job ${jobId} segment ${String(idx)}: expected state '${expectedState}' but found '${actualState}'`,
    );
    this.name = "SegmentStateError";
  }
}
