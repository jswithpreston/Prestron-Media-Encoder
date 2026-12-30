/**
 * SQLite implementation of JournalStore using node:sqlite (built-in, Node ≥ 22.5).
 *
 * WAL mode + synchronous=FULL ensures the journal survives kill -9 and power cuts.
 * Transactions are managed with explicit BEGIN/COMMIT/ROLLBACK since node:sqlite
 * does not have a `.transaction()` helper like better-sqlite3.
 */

import { createRequire } from "node:module";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { copyFileSync, chmodSync, existsSync, renameSync } from "node:fs";
import { getProcessStartTime } from "./processIdentity.js";
import { suppressSqliteExperimentalWarning } from "../../platform/suppressExperimentalWarning.js";

// Ensure SQLite warning filter is installed before loading node:sqlite
suppressSqliteExperimentalWarning();

const require = createRequire(import.meta.url);

type DatabaseSyncCtor = new (path: string) => DatabaseSyncType;

/** Load node:sqlite lazily with a clear error on unsupported Node versions. */
function loadDatabaseSync(): DatabaseSyncCtor {
  try {
    const mod = require("node:sqlite") as { DatabaseSync?: DatabaseSyncCtor };
    if (typeof mod.DatabaseSync !== "function") {
      throw new Error("node:sqlite does not export DatabaseSync");
    }
    return mod.DatabaseSync;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Prestron needs Node.js >= 22.5 with the built-in node:sqlite module ` +
        `(running ${process.version}). Upgrade Node.js and try again. (${reason})`,
      { cause: err },
    );
  }
}
import type { MediaInfo } from "../probe/index.js";
import {
  SegmentStateError,
  StateTransitionError,
  type Batch,
  type BatchStatus,
  type Job,
  type JobState,
  type JournalStore,
  type EncodeHistoryRecord,
  type JobSegment,
  type NewJobSegment,
  type SegmentState,
} from "./journalStore.js";

// ---------------------------------------------------------------------------
// Schema DDL
// ---------------------------------------------------------------------------

const MIGRATION_1_SQL = `
CREATE TABLE IF NOT EXISTS batches (
  id          TEXT PRIMARY KEY,
  root_path   TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  finished_at INTEGER,
  status      TEXT NOT NULL CHECK(status IN ('active','done','failed','partial')),
  options_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS jobs (
  id              TEXT PRIMARY KEY,
  batch_id        TEXT NOT NULL REFERENCES batches(id),
  source_path     TEXT NOT NULL,
  source_size     INTEGER NOT NULL,
  source_mtime_ms INTEGER NOT NULL,
  output_path     TEXT NOT NULL,
  state           TEXT NOT NULL CHECK(state IN (
    'pending','encoding','verifying','done','failed','skipped','interrupted'
  )),
  plan_json       TEXT NOT NULL,
  attempts        INTEGER NOT NULL DEFAULT 0,
  error           TEXT,
  started_at      INTEGER,
  finished_at     INTEGER,
  output_size     INTEGER,
  ffmpeg_pid      INTEGER
);

CREATE INDEX IF NOT EXISTS idx_jobs_batch ON jobs(batch_id);
CREATE INDEX IF NOT EXISTS idx_jobs_state ON jobs(state);

CREATE TABLE IF NOT EXISTS probe_cache (
  path        TEXT PRIMARY KEY,
  size        INTEGER NOT NULL,
  mtime_ms    INTEGER NOT NULL,
  probe_json  TEXT NOT NULL,
  probed_at   INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_probe_cache_lookup ON probe_cache(path, size, mtime_ms);

CREATE TABLE IF NOT EXISTS encode_history (
  id                      TEXT PRIMARY KEY,
  source_path             TEXT NOT NULL,
  source_size_bytes       INTEGER NOT NULL,
  output_size_bytes       INTEGER NOT NULL,
  source_codec            TEXT NOT NULL,
  target_codec            TEXT NOT NULL,
  profile_name            TEXT NOT NULL,
  crf                     INTEGER NOT NULL,
  preset                  TEXT NOT NULL,
  bpp                     REAL NOT NULL,
  duration_secs           REAL NOT NULL,
  encode_duration_ms      INTEGER NOT NULL,
  compression_ratio       REAL NOT NULL,
  video_compression_ratio REAL NOT NULL,
  timestamp               INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_encode_history_lookup ON encode_history(source_codec, profile_name);
`;

/** Segment checkpoints for resumable jobs (docs/segment-resume.md). */
const MIGRATION_3_SQL = `
CREATE TABLE IF NOT EXISTS job_segments (
  job_id      TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  idx         INTEGER NOT NULL CHECK(idx >= 0),
  start_secs  REAL NOT NULL,
  end_secs    REAL NOT NULL,
  state       TEXT NOT NULL CHECK(state IN ('pending','encoding','verified','failed')),
  part_path   TEXT NOT NULL,
  size_bytes  INTEGER,
  fingerprint TEXT NOT NULL,
  started_at  INTEGER,
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (job_id, idx)
);
`;

interface Migration {
  version: number;
  /** Runs inside a write transaction; user_version is bumped afterwards. */
  up: (db: DatabaseSyncType) => void;
}

function hasColumn(db: DatabaseSyncType, table: string, column: string): boolean {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return rows.some((r) => r.name === column);
}

function addColumnIfMissing(
  db: DatabaseSyncType,
  table: string,
  column: string,
  decl: string,
): void {
  if (!hasColumn(db, table, column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`);
  }
}

/**
 * Ordered, append-only migrations. Never edit a shipped migration; add a new one.
 * Version 1 is the original schema (also adopted by pre-versioned databases).
 */
const MIGRATIONS: readonly Migration[] = [
  { version: 1, up: (db) => db.exec(MIGRATION_1_SQL) },
  {
    version: 2,
    up: (db) => {
      addColumnIfMissing(db, "jobs", "progress_pct", "REAL");
      addColumnIfMissing(db, "jobs", "last_progress_at", "INTEGER");
      addColumnIfMissing(db, "jobs", "ffmpeg_pid_start", "TEXT");
      addColumnIfMissing(db, "jobs", "output_size", "INTEGER");
    },
  },
  { version: 3, up: (db) => db.exec(MIGRATION_3_SQL) },
];

export const LATEST_SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1]?.version ?? 0;

const ACTIVE_STATES: readonly JobState[] = ["encoding", "verifying"];

// ---------------------------------------------------------------------------
// SqliteJournalStore
// ---------------------------------------------------------------------------

class SqliteJournalStore implements JournalStore {
  private readonly db: DatabaseSyncType;
  readonly warnings: string[] = [];

  constructor(dbPath: string) {
    const DatabaseSync = loadDatabaseSync();
    this.db = new DatabaseSync(dbPath);
    try {
      this.init(dbPath);
    } catch (err) {
      try {
        this.db.close();
      } catch {
        /* ignore */
      }
      throw err;
    }
  }

  private init(dbPath: string): void {
    const isFile = dbPath !== ":memory:" && dbPath !== "";

    // Must be first so every later statement waits for locks instead of failing.
    this.db.exec("PRAGMA busy_timeout=5000");
    if (isFile) this.integrityCheck();
    this.db.exec("PRAGMA foreign_keys=ON");
    this.db.exec("PRAGMA synchronous=FULL");

    const rawMode = this.pragma("journal_mode=WAL");
    const mode = (typeof rawMode === "string" ? rawMode : "").toLowerCase();
    if (mode !== "wal" && !(mode === "memory" && !isFile)) {
      this.warnings.push(
        `SQLite journal_mode is '${mode}' instead of 'wal'; the job journal is less ` +
          `crash-safe on this filesystem.`,
      );
    }

    this.migrate(dbPath, isFile);
    if (isFile) {
      try {
        chmodSync(dbPath, 0o600);
      } catch {
        /* ignore */
      }
    }
  }

  /** PRAGMA quick_check; throws JournalCorruptError when the file is damaged. */
  private integrityCheck(): void {
    let rows: Record<string, unknown>[];
    try {
      rows = this.db.prepare("PRAGMA quick_check").all();
    } catch (err) {
      if (isCorruptionError(err)) {
        throw new JournalCorruptError(err instanceof Error ? err.message : String(err));
      }
      throw err;
    }
    const results = rows.map((r) => String(Object.values(r)[0]));
    if (results.length !== 1 || results[0] !== "ok") {
      throw new JournalCorruptError(results.slice(0, 5).join("; ") || "quick_check failed");
    }
  }

  private migrate(dbPath: string, isFile: boolean): void {
    const current = Number(this.pragma("user_version") ?? 0);
    if (current >= LATEST_SCHEMA_VERSION) return;

    const hasData =
      (this.db
        .prepare(`SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name='jobs'`)
        .get() as unknown) !== undefined;
    if (isFile && hasData) {
      const backup = `${dbPath}.bak-v${String(current)}`;
      if (!existsSync(backup)) {
        try {
          this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
          copyFileSync(dbPath, backup);
          chmodSync(backup, 0o600);
        } catch (err) {
          this.warnings.push(
            `Could not back up journal before migration: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }

    for (const m of MIGRATIONS) {
      if (m.version <= current) continue;
      this.db.exec("BEGIN IMMEDIATE");
      try {
        m.up(this.db);
        this.db.exec(`PRAGMA user_version=${String(m.version)}`);
        this.db.exec("COMMIT");
      } catch (err) {
        try {
          this.db.exec("ROLLBACK");
        } catch {
          /* ignore */
        }
        throw err;
      }
    }
  }

  createBatch(batch: Omit<Batch, "id">): Batch {
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO batches (id, root_path, created_at, finished_at, status, options_json)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        batch.rootPath,
        batch.createdAt,
        batch.finishedAt ?? null,
        batch.status,
        batch.optionsJson,
      );
    return { ...batch, id };
  }

  getBatch(id: string): Batch | undefined {
    const row = this.db.prepare(`SELECT * FROM batches WHERE id = ?`).get(id) as
      Record<string, unknown> | undefined;
    return row ? rowToBatch(row) : undefined;
  }

  getActiveBatch(rootPath: string): Batch | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM batches WHERE root_path = ? AND status = 'active'
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(rootPath) as Record<string, unknown> | undefined;
    return row ? rowToBatch(row) : undefined;
  }

  updateBatch(id: string, updates: Partial<Pick<Batch, "status" | "finishedAt">>): void {
    this.db
      .prepare(
        `UPDATE batches SET status = COALESCE(?, status),
         finished_at = COALESCE(?, finished_at) WHERE id = ?`,
      )
      .run(updates.status ?? null, updates.finishedAt ?? null, id);
  }

  updateBatchOptions(batchId: string, optionsJson: string): boolean {
    const info = this.db
      .prepare(`UPDATE batches SET options_json = ? WHERE id = ? AND status = 'active'`)
      .run(optionsJson, batchId);
    return info.changes > 0;
  }

  createJob(job: Omit<Job, "id">): Job {
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO jobs
           (id, batch_id, source_path, source_size, source_mtime_ms, output_path,
            state, plan_json, attempts, error, started_at, finished_at, output_size, ffmpeg_pid)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        job.batchId,
        job.sourcePath,
        job.sourceSize,
        job.sourceMtimeMs,
        job.outputPath,
        job.state,
        job.planJson,
        job.attempts,
        job.error ?? null,
        job.startedAt ?? null,
        job.finishedAt ?? null,
        job.outputSize ?? null,
        job.ffmpegPid ?? null,
      );
    return { ...job, id };
  }

  getJob(id: string): Job | undefined {
    const row = this.db.prepare(`SELECT * FROM jobs WHERE id = ?`).get(id) as
      Record<string, unknown> | undefined;
    return row ? rowToJob(row) : undefined;
  }

  getJobsForBatch(batchId: string): Job[] {
    const rows = this.db
      .prepare(`SELECT * FROM jobs WHERE batch_id = ? ORDER BY rowid`)
      .all(batchId) as Record<string, unknown>[];
    return rows.map(rowToJob);
  }

  getJobsForRoot(rootPath: string): Job[] {
    const rows = this.db
      .prepare(
        `SELECT j.* FROM jobs j
         JOIN batches b ON b.id = j.batch_id
         WHERE b.root_path = ?
         ORDER BY j.rowid`,
      )
      .all(rootPath) as Record<string, unknown>[];
    return rows.map(rowToJob);
  }

  findJobBySourcePath(sourcePath: string): Job | undefined {
    const row = this.db
      .prepare(`SELECT * FROM jobs WHERE source_path = ? ORDER BY rowid DESC LIMIT 1`)
      .get(sourcePath) as Record<string, unknown> | undefined;
    return row ? rowToJob(row) : undefined;
  }

  resetJobToPending(id: string): void {
    this.db
      .prepare(
        `UPDATE jobs
         SET state = 'pending',
             attempts = attempts + 1,
             error = NULL,
             started_at = NULL,
             finished_at = NULL,
             output_size = NULL,
             ffmpeg_pid = NULL,
             ffmpeg_pid_start = NULL,
             progress_pct = NULL,
             last_progress_at = NULL
         WHERE id = ?
           AND state IN ('failed','interrupted','encoding','verifying','done')`,
      )
      .run(id);
  }

  updateJobProgress(id: string, progressPct: number, at: number = Date.now()): void {
    const pct = Math.max(0, Math.min(100, progressPct));
    this.db
      .prepare(`UPDATE jobs SET progress_pct = ?, last_progress_at = ? WHERE id = ?`)
      .run(pct, at, id);
  }

  transitionJobState(
    id: string,
    from: JobState,
    to: JobState,
    updates?: Partial<
      Pick<Job, "error" | "startedAt" | "finishedAt" | "outputSize" | "attempts" | "ffmpegPid">
    >,
  ): void {
    // Manual transaction: BEGIN → check state → update → COMMIT (or ROLLBACK on error)
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db.prepare(`SELECT state FROM jobs WHERE id = ?`).get(id) as
        Record<string, unknown> | undefined;

      if (!row) {
        this.db.exec("ROLLBACK");
        throw new StateTransitionError(id, from, "pending");
      }
      const currentState = String(row["state"]);
      if (currentState !== from) {
        this.db.exec("ROLLBACK");
        throw new StateTransitionError(id, from, currentState as JobState);
      }
      const newPid = updates?.ffmpegPid;
      const setPid = newPid !== undefined && newPid > 1;
      const clearPid = !setPid && !ACTIVE_STATES.includes(to);
      this.db
        .prepare(
          `UPDATE jobs SET state = ?,
           error = COALESCE(?, error),
           started_at = COALESCE(?, started_at),
           finished_at = COALESCE(?, finished_at),
           output_size = COALESCE(?, output_size),
           attempts = COALESCE(?, attempts),
           ffmpeg_pid = CASE WHEN ? = 1 THEN NULL ELSE COALESCE(?, ffmpeg_pid) END,
           ffmpeg_pid_start = CASE WHEN ? = 1 THEN NULL ELSE COALESCE(?, ffmpeg_pid_start) END
           WHERE id = ?`,
        )
        .run(
          to,
          updates?.error ?? null,
          updates?.startedAt ?? null,
          updates?.finishedAt ?? null,
          updates?.outputSize ?? null,
          updates?.attempts ?? null,
          clearPid ? 1 : 0,
          setPid ? newPid : null,
          clearPid ? 1 : 0,
          setPid ? getProcessStartTime(newPid) : null,
          id,
        );
      this.db.exec("COMMIT");
    } catch (err) {
      // If the db.exec("ROLLBACK") or COMMIT already ran, this may throw — ignore
      try {
        this.db.exec("ROLLBACK");
      } catch {
        /* already rolled back */
      }
      throw err;
    }
  }

  createJobSegments(jobId: string, segments: NewJobSegment[]): JobSegment[] {
    const now = Date.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.db
        .prepare(`SELECT COUNT(*) AS n FROM job_segments WHERE job_id = ?`)
        .get(jobId) as { n: number };
      if (existing.n > 0) {
        throw new Error(`Job ${jobId} already has a segment plan`);
      }
      const insert = this.db.prepare(
        `INSERT INTO job_segments
           (job_id, idx, start_secs, end_secs, state, part_path, fingerprint, updated_at)
         VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)`,
      );
      for (const seg of segments) {
        insert.run(jobId, seg.idx, seg.startSecs, seg.endSecs, seg.partPath, seg.fingerprint, now);
      }
      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        /* ignore */
      }
      throw err;
    }
    return this.getJobSegments(jobId);
  }

  getJobSegments(jobId: string): JobSegment[] {
    const rows = this.db
      .prepare(`SELECT * FROM job_segments WHERE job_id = ? ORDER BY idx`)
      .all(jobId) as Record<string, unknown>[];
    return rows.map(rowToSegment);
  }

  transitionSegmentState(
    jobId: string,
    idx: number,
    from: SegmentState,
    to: SegmentState,
    updates?: { sizeBytes?: number },
  ): void {
    const now = Date.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db
        .prepare(`SELECT state FROM job_segments WHERE job_id = ? AND idx = ?`)
        .get(jobId, idx) as { state: string } | undefined;
      if (!row) throw new SegmentStateError(jobId, idx, from, "missing");
      if (row.state !== from) {
        throw new SegmentStateError(jobId, idx, from, row.state as SegmentState);
      }
      this.db
        .prepare(
          `UPDATE job_segments SET state = ?,
             size_bytes = CASE WHEN ? = 'pending' THEN NULL ELSE COALESCE(?, size_bytes) END,
             started_at = CASE WHEN ? = 'encoding' THEN ? ELSE started_at END,
             updated_at = ?
           WHERE job_id = ? AND idx = ?`,
        )
        .run(to, to, updates?.sizeBytes ?? null, to, now, now, jobId, idx);
      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        /* ignore */
      }
      throw err;
    }
  }

  resetActiveSegments(jobId: string): number {
    const info = this.db
      .prepare(
        `UPDATE job_segments SET state = 'pending', size_bytes = NULL, updated_at = ?
         WHERE job_id = ? AND state IN ('encoding','failed')`,
      )
      .run(Date.now(), jobId);
    return Number(info.changes);
  }

  deleteJobSegments(jobId: string): number {
    const info = this.db.prepare(`DELETE FROM job_segments WHERE job_id = ?`).run(jobId);
    return Number(info.changes);
  }

  pragma(name: string): unknown {
    if (!/^[a-z_]+(=[A-Za-z0-9_]+)?$/i.test(name)) throw new Error(`Invalid pragma: ${name}`);
    const row = this.db.prepare(`PRAGMA ${name}`).get() as Record<string, unknown> | undefined;
    return row !== undefined ? Object.values(row)[0] : undefined;
  }

  getCachedProbe(filePath: string, sizeBytes: number, mtimeMs: number): MediaInfo | null {
    const row = this.db
      .prepare(`SELECT probe_json, size, mtime_ms FROM probe_cache WHERE path = ?`)
      .get(filePath) as { probe_json: string; size: number; mtime_ms: number } | undefined;
    if (!row) return null;
    if (row.size !== sizeBytes || row.mtime_ms !== mtimeMs) {
      this.db.prepare(`DELETE FROM probe_cache WHERE path = ?`).run(filePath);
      return null;
    }
    try {
      return JSON.parse(row.probe_json) as MediaInfo;
    } catch {
      return null;
    }
  }

  cacheProbe(mediaInfo: MediaInfo, mtimeMs: number): void {
    const json = JSON.stringify(mediaInfo);
    this.db
      .prepare(
        `INSERT OR REPLACE INTO probe_cache (path, size, mtime_ms, probe_json, probed_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(mediaInfo.path, mediaInfo.sizeBytes, mtimeMs, json, Date.now());
  }

  recordEncodeHistory(record: EncodeHistoryRecord): void {
    const id = record.id ?? randomUUID();
    this.db
      .prepare(
        `INSERT INTO encode_history (
           id, source_path, source_size_bytes, output_size_bytes,
           source_codec, target_codec, profile_name, crf, preset,
           bpp, duration_secs, encode_duration_ms,
           compression_ratio, video_compression_ratio, timestamp
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        record.sourcePath,
        record.sourceSizeBytes,
        record.outputSizeBytes,
        record.sourceCodec,
        record.targetCodec,
        record.profileName,
        record.crf,
        record.preset,
        record.bpp,
        record.durationSecs,
        record.encodeDurationMs,
        record.compressionRatio,
        record.videoCompressionRatio,
        record.timestamp,
      );
  }

  getEncodeHistory(sourceCodec?: string, profileName?: string, limit = 50): EncodeHistoryRecord[] {
    let sql = `SELECT * FROM encode_history`;
    const clauses: string[] = [];
    const params: (string | number)[] = [];

    if (sourceCodec) {
      clauses.push(`source_codec = ?`);
      params.push(sourceCodec.toLowerCase());
    }
    if (profileName) {
      clauses.push(`profile_name = ?`);
      params.push(profileName);
    }
    if (clauses.length > 0) {
      sql += ` WHERE ` + clauses.join(" AND ");
    }
    sql += ` ORDER BY timestamp DESC LIMIT ?`;
    params.push(limit);

    const rows = this.db.prepare(sql).all(...params) as Record<string, unknown>[];
    return rows.map((row) => ({
      id: String(row["id"]),
      sourcePath: String(row["source_path"]),
      sourceSizeBytes: Number(row["source_size_bytes"]),
      outputSizeBytes: Number(row["output_size_bytes"]),
      sourceCodec: String(row["source_codec"]),
      targetCodec: String(row["target_codec"]),
      profileName: String(row["profile_name"]),
      crf: Number(row["crf"]),
      preset: String(row["preset"]),
      bpp: Number(row["bpp"]),
      durationSecs: Number(row["duration_secs"]),
      encodeDurationMs: Number(row["encode_duration_ms"]),
      compressionRatio: Number(row["compression_ratio"]),
      videoCompressionRatio: Number(row["video_compression_ratio"]),
      timestamp: Number(row["timestamp"]),
    }));
  }

  deleteJob(id: string): boolean {
    const info = this.db
      .prepare(`DELETE FROM jobs WHERE id = ? AND state NOT IN ('encoding','verifying')`)
      .run(id);
    return info.changes > 0;
  }

  getBatchesForRoot(rootPath: string): Batch[] {
    const rows = this.db
      .prepare(`SELECT * FROM batches WHERE root_path = ? ORDER BY created_at, rowid`)
      .all(rootPath) as Record<string, unknown>[];
    return rows.map(rowToBatch);
  }

  deleteBatchIfEmpty(id: string): boolean {
    const info = this.db
      .prepare(
        `DELETE FROM batches WHERE id = ? AND NOT EXISTS (SELECT 1 FROM jobs WHERE batch_id = ?)`,
      )
      .run(id, id);
    return info.changes > 0;
  }

  close(): void {
    this.db.close();
  }
}

/** The journal file failed PRAGMA quick_check or is not a SQLite database. */
export class JournalCorruptError extends Error {
  constructor(detail: string) {
    super(`Journal database is corrupt: ${detail}`);
    this.name = "JournalCorruptError";
  }
}

/** SQLITE_CORRUPT (11) and SQLITE_NOTADB (26), by code or message. */
function isCorruptionError(err: unknown): boolean {
  if (err instanceof JournalCorruptError) return true;
  const e = err as { errcode?: unknown; message?: unknown } | null;
  const code = typeof e?.errcode === "number" ? e.errcode & 0xff : null;
  if (code === 11 || code === 26) return true;
  const msg = typeof e?.message === "string" ? e.message : "";
  return /malformed|not a database|database disk image|file is encrypted/i.test(msg);
}

// ---------------------------------------------------------------------------
// Row mappers
// ---------------------------------------------------------------------------

function rowToBatch(row: Record<string, unknown>): Batch {
  const finishedAt = row["finished_at"];
  return {
    id: String(row["id"]),
    rootPath: String(row["root_path"]),
    createdAt: Number(row["created_at"]),
    ...(finishedAt != null ? { finishedAt: Number(finishedAt) } : {}),
    status: String(row["status"]) as BatchStatus,
    optionsJson: String(row["options_json"]),
  };
}

function rowToJob(row: Record<string, unknown>): Job {
  const error = row["error"];
  const startedAt = row["started_at"];
  const finishedAt = row["finished_at"];
  const outputSize = row["output_size"];
  const ffmpegPid = row["ffmpeg_pid"];
  const pidStart = row["ffmpeg_pid_start"];
  const progressPct = row["progress_pct"];
  const lastProgressAt = row["last_progress_at"];
  return {
    id: String(row["id"]),
    batchId: String(row["batch_id"]),
    sourcePath: String(row["source_path"]),
    sourceSize: Number(row["source_size"]),
    sourceMtimeMs: Number(row["source_mtime_ms"]),
    outputPath: String(row["output_path"]),
    state: String(row["state"]) as JobState,
    planJson: String(row["plan_json"]),
    attempts: Number(row["attempts"]),
    ...(typeof error === "string" ? { error } : {}),
    ...(startedAt != null ? { startedAt: Number(startedAt) } : {}),
    ...(finishedAt != null ? { finishedAt: Number(finishedAt) } : {}),
    ...(outputSize != null ? { outputSize: Number(outputSize) } : {}),
    ...(ffmpegPid != null ? { ffmpegPid: Number(ffmpegPid) } : {}),
    ...(typeof pidStart === "string" ? { ffmpegPidStart: pidStart } : {}),
    ...(progressPct != null ? { progressPct: Number(progressPct) } : {}),
    ...(lastProgressAt != null ? { lastProgressAt: Number(lastProgressAt) } : {}),
  };
}

function rowToSegment(row: Record<string, unknown>): JobSegment {
  const size = row["size_bytes"];
  const startedAt = row["started_at"];
  return {
    jobId: String(row["job_id"]),
    idx: Number(row["idx"]),
    startSecs: Number(row["start_secs"]),
    endSecs: Number(row["end_secs"]),
    state: String(row["state"]) as SegmentState,
    partPath: String(row["part_path"]),
    ...(size != null ? { sizeBytes: Number(size) } : {}),
    fingerprint: String(row["fingerprint"]),
    ...(startedAt != null ? { startedAt: Number(startedAt) } : {}),
    updatedAt: Number(row["updated_at"]),
  };
}

/**
 * Factory — creates a JournalStore backed by a SQLite database at `dbPath`.
 * Use ':memory:' for in-memory databases (useful in tests).
 */
export function createSqliteJournalStore(dbPath: string): JournalStore {
  try {
    return new SqliteJournalStore(dbPath);
  } catch (err) {
    if (dbPath === ":memory:" || dbPath === "" || !isCorruptionError(err)) throw err;
    const backup = quarantineCorruptJournal(dbPath);
    const store = new SqliteJournalStore(dbPath);
    const reason = err instanceof Error ? err.message : String(err);
    store.warnings.push(
      `The job journal was corrupt and has been moved to ${backup}; a fresh journal was ` +
        `started, so previous progress is no longer tracked. Run "prestron clean <folder> ` +
        `--rebuild-journal --yes" to re-register finished outputs. (${reason})`,
    );
    return store;
  }
}

/**
 * Move a corrupt journal (and its -wal/-shm sidecars) aside as
 * `<db>.corrupt-<timestamp>` so a fresh one can be created. Returns the backup path.
 */
export function quarantineCorruptJournal(dbPath: string, now: Date = new Date()): string {
  const ts = now.toISOString().replace(/[:.]/g, "-");
  const backup = `${dbPath}.corrupt-${ts}`;
  renameSync(dbPath, backup);
  for (const suffix of ["-wal", "-shm"]) {
    if (existsSync(dbPath + suffix)) {
      try {
        renameSync(dbPath + suffix, backup + suffix);
      } catch {
        /* best effort: a stale sidecar would be ignored or recreated */
      }
    }
  }
  return backup;
}
