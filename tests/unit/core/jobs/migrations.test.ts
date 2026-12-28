import { describe, it, expect } from "vitest";
import { mkdtemp, rm, readdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  createSqliteJournalStore,
  LATEST_SCHEMA_VERSION,
} from "../../../../src/core/jobs/sqliteJournalStore.js";

const require = createRequire(import.meta.url);

describe("journal migrations and pragmas", () => {
  it("sets user_version, busy_timeout and foreign_keys on a fresh db", async () => {
    const dir = await mkdtemp(join(tmpdir(), "prestron-mig-"));
    try {
      const s = createSqliteJournalStore(join(dir, "j.db"));
      expect(s.pragma("user_version")).toBe(LATEST_SCHEMA_VERSION);
      expect(s.pragma("busy_timeout")).toBe(5000);
      expect(s.pragma("foreign_keys")).toBe(1);
      expect(s.pragma("journal_mode")).toBe("wal");
      expect(s.warnings ?? []).toEqual([]);
      s.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("upgrades a pre-versioned db, keeps data, and writes a backup", async () => {
    const dir = await mkdtemp(join(tmpdir(), "prestron-mig-"));
    const path = join(dir, "j.db");
    try {
      const { DatabaseSync } = require("node:sqlite") as {
        DatabaseSync: new (p: string) => {
          exec: (s: string) => void;
          close: () => void;
        };
      };
      const raw = new DatabaseSync(path);
      raw.exec(`
        CREATE TABLE batches (id TEXT PRIMARY KEY, root_path TEXT NOT NULL, created_at INTEGER NOT NULL,
          finished_at INTEGER, status TEXT NOT NULL, options_json TEXT NOT NULL);
        CREATE TABLE jobs (id TEXT PRIMARY KEY, batch_id TEXT NOT NULL, source_path TEXT NOT NULL,
          source_size INTEGER NOT NULL, source_mtime_ms INTEGER NOT NULL, output_path TEXT NOT NULL,
          state TEXT NOT NULL, plan_json TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, error TEXT,
          started_at INTEGER, finished_at INTEGER, output_size INTEGER, ffmpeg_pid INTEGER);
        INSERT INTO batches VALUES ('b','/r',1,NULL,'active','{}');
        INSERT INTO jobs VALUES ('j','b','/r/a',1,1,'/r/o','pending','{}',0,NULL,NULL,NULL,NULL,NULL);
      `);
      raw.close();

      const s = createSqliteJournalStore(path);
      expect(s.pragma("user_version")).toBe(LATEST_SCHEMA_VERSION);
      expect(s.getJob("j")?.state).toBe("pending");
      s.updateJobProgress?.("j", 42.5, 1000);
      expect(s.getJob("j")?.progressPct).toBe(42.5);
      expect(s.getJob("j")?.lastProgressAt).toBe(1000);
      s.close();
      expect((await readdir(dir)).some((f) => f.includes(".bak-v0"))).toBe(true);

      // idempotent reopen
      const again = createSqliteJournalStore(path);
      expect(again.pragma("user_version")).toBe(LATEST_SCHEMA_VERSION);
      again.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
