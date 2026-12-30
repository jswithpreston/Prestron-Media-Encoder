/**
 * CLI commands end to end through the commander program, with real
 * ffmpeg/ffprobe on tiny generated clips and an isolated journal (XDG dirs in
 * a temp folder): scan, analyze, profiles, encode, report, verify, resume
 * --dry-run, plus their usage/failure exit codes.
 *
 * Skips when ffmpeg is missing (CI sets PRESTRON_REQUIRE_FFMPEG=1).
 */
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ffmpegUsable } from "../../helpers/ffmpegAvailable.js";
import { buildProgram } from "../../../src/bin/program.js";
import { ExitError } from "../../../src/cli/errors.js";
import { _resetCapabilitiesCache } from "../../../src/cli/getCapabilities.js";

const usable = ffmpegUsable({ encoders: ["libx265", "aac"] });

function makeClip(path: string, seconds: number): void {
  execFileSync(
    "ffmpeg",
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      `testsrc2=d=${String(seconds)}:s=160x90:r=12`,
      "-f",
      "lavfi",
      "-i",
      `sine=d=${String(seconds)}:f=440`,
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-c:a",
      "aac",
      "-shortest",
      "-y",
      path,
    ],
    { stdio: "ignore" },
  );
}

/** Run `prestron <args>` and capture everything it prints. */
async function run(...args: string[]): Promise<{ out: string; error: unknown; exitCode: number }> {
  const chunks: string[] = [];
  const push = (...a: unknown[]) => void chunks.push(a.map(String).join(" ") + "\n");
  const log = vi.spyOn(console, "log").mockImplementation(push);
  const err = vi.spyOn(console, "error").mockImplementation(push);
  const warn = vi.spyOn(console, "warn").mockImplementation(push);
  const write = vi.spyOn(process.stdout, "write").mockImplementation((s: string | Uint8Array) => {
    chunks.push(String(s));
    return true;
  });
  const ewrite = vi.spyOn(process.stderr, "write").mockImplementation((s: string | Uint8Array) => {
    chunks.push(String(s));
    return true;
  });
  process.exitCode = undefined;
  let error: unknown = null;
  try {
    const p = buildProgram("0.0.0-test");
    const cfg = {
      writeOut: (s: string) => void chunks.push(s),
      writeErr: (s: string) => void chunks.push(s),
    };
    p.configureOutput(cfg);
    for (const c of p.commands) c.configureOutput(cfg);
    await p.parseAsync(["node", "prestron", ...args]);
  } catch (e) {
    error = e;
  } finally {
    log.mockRestore();
    err.mockRestore();
    warn.mockRestore();
    write.mockRestore();
    ewrite.mockRestore();
  }
  const exitCode =
    error instanceof ExitError
      ? error.exitCode
      : typeof process.exitCode === "number"
        ? process.exitCode
        : 0;
  process.exitCode = undefined;
  return { out: chunks.join(""), error, exitCode };
}

let home: string;
let dir: string;
let empty: string;
const savedEnv: Record<string, string | undefined> = {};

describe.skipIf(!usable)(
  "CLI commands with real ffmpeg",
  () => {
    beforeAll(async () => {
      home = await mkdtemp(join(tmpdir(), "prestron-cli-home-"));
      for (const k of ["XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME"]) {
        savedEnv[k] = process.env[k];
        process.env[k] = join(home, k.toLowerCase());
      }
      dir = await mkdtemp(join(tmpdir(), "prestron-cli-"));
      makeClip(join(dir, "Show.S01E01.mkv"), 2);
      makeClip(join(dir, "Show.S01E02.mkv"), 2);
      await writeFile(join(dir, "readme.txt"), "not a video");
      empty = await mkdtemp(join(tmpdir(), "prestron-cli-empty-"));
    });

    afterAll(async () => {
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) Reflect.deleteProperty(process.env, k);
        else process.env[k] = v;
      }
      await rm(home, { recursive: true, force: true });
      await rm(dir, { recursive: true, force: true });
      await rm(empty, { recursive: true, force: true });
    });

    afterEach(() => {
      _resetCapabilitiesCache();
    });

    describe("scan", () => {
      it("lists files with episode tags, sizes, totals and skipped non-video files", async () => {
        const r = await run("scan", dir);
        expect(r.exitCode).toBe(0);
        expect(r.out).toContain("Show.S01E01.mkv [S01E01]");
        expect(r.out).toMatch(/\(\d+(\.\d)? KB\)/);
        expect(r.out).toContain("Found 2 file(s)");
        expect(r.out).toMatch(/Skipped: 1 non-video file\(s\)/);
      });

      it("reports an empty folder (music kind says audio)", async () => {
        expect((await run("scan", empty)).out).toContain("No video files found in");
        expect((await run("scan", empty, "--kind", "music")).out).toMatch(/No (audio|music) files/);
      });

      it("rejects an unknown --kind with usage exit 2", async () => {
        const r = await run("scan", dir, "--kind", "spaceship");
        expect(r.exitCode).toBe(2);
        expect((r.error as Error).message).toContain('got "spaceship"');
      });

      it("warns about probable duplicate episodes", async () => {
        const dup = await mkdtemp(join(tmpdir(), "prestron-cli-dup-"));
        try {
          await mkdir(join(dup, "a"));
          await mkdir(join(dup, "b"));
          await writeFile(join(dup, "a", "Show.S01E01.mkv"), "x");
          await writeFile(join(dup, "b", "Show S01E01 720p.mkv"), "y");
          const r = await run("scan", dup);
          expect(r.out).toContain("probable duplicate episode group(s)");
        } finally {
          await rm(dup, { recursive: true, force: true });
        }
      });
    });

    describe("analyze", () => {
      it("prints the folder summary, per-file status and the detailed breakdown", async () => {
        const r = await run("analyze", dir, "--detail");
        expect(r.exitCode).toBe(0);
        expect(r.out).toContain(`Scan & Analysis: ${dir}`);
        expect(r.out).toContain("Found 2 file(s)");
        expect(r.out).toMatch(/H264 160x90 @ 12\.00 fps/);
        expect(r.out).toContain("Container:");
        expect(r.out).toContain("Audio tracks:");
        expect(r.out).toMatch(/AAC/);
      });

      it("--json emits versioned JSON with a plan per file", async () => {
        const r = await run("analyze", dir, "--json");
        const parsed = JSON.parse(r.out) as {
          schemaVersion: number;
          summary: { totalFiles: number };
          files: { file: string; plan: { videoAction: string } | null }[];
        };
        expect(parsed.schemaVersion).toBe(1);
        expect(parsed.summary.totalFiles).toBe(2);
        expect(parsed.files.map((f) => f.plan?.videoAction)).toEqual(["encode", "encode"]);
      });

      it("an empty folder gives a zero summary (json) or a plain message", async () => {
        const j = JSON.parse((await run("analyze", empty, "--json")).out) as {
          summary: { totalFiles: number };
          files: unknown[];
        };
        expect(j.summary.totalFiles).toBe(0);
        expect(j.files).toEqual([]);
        expect((await run("analyze", empty)).out).toContain("No video files found in:");
      });

      it("a broken file is listed with its probe error", async () => {
        const bad = await mkdtemp(join(tmpdir(), "prestron-cli-bad-"));
        try {
          await writeFile(join(bad, "broken.mkv"), "definitely not matroska");
          const r = await run("analyze", bad);
          expect(r.out).toContain("ERROR:");
        } finally {
          await rm(bad, { recursive: true, force: true });
        }
      });

      it("a missing ffmpeg binary exits 3 with a clear message", async () => {
        const r = await run("analyze", dir, "--ffmpeg-path", join(empty, "no-such-ffmpeg"));
        expect(r.exitCode).toBe(3);
        expect(r.error).toBeInstanceOf(ExitError);
      });
    });

    describe("profiles", () => {
      it("prints a table and JSON", async () => {
        const t = await run("profiles");
        expect(t.out).toContain("Available profiles:");
        expect(t.out).toMatch(/series\s+libx265/);
        const j = JSON.parse((await run("profiles", "--json")).out) as { name: string }[];
        expect(j.map((p) => p.name)).toEqual(expect.arrayContaining(["movie", "series", "anime"]));
      });
    });

    describe("report / verify / resume before any encode", () => {
      it("report exits 1 when the folder has no batch", async () => {
        const r = await run("report", empty);
        expect(r.exitCode).toBe(1);
        expect((r.error as Error).message).toContain("No batch found for:");
      });

      it("verify finds nothing to check", async () => {
        const r = await run("verify", empty);
        expect(r.exitCode).toBe(0);
        expect(r.out).toContain("No encoded outputs found to verify");
      });

      it("resume --dry-run says there is nothing to resume", async () => {
        const r = await run("resume", empty, "--dry-run");
        expect(r.out).toContain("Nothing to resume.");
      });
    });

    describe("encode --dry-run and usage errors", () => {
      it("refuses to run without --dry-run or --yes (usage exit 2)", async () => {
        const r = await run("encode", dir);
        expect(r.exitCode).toBe(2);
        expect((r.error as Error).message).toContain("--dry-run");
      });

      it("rejects an out-of-range --crf with usage exit 2", async () => {
        const r = await run("encode", dir, "--dry-run", "--crf", "99");
        expect(r.exitCode).toBe(2);
      });

      it("prints the plan and the ffmpeg command line without encoding", async () => {
        const r = await run("encode", dir, "--dry-run", "--profile", "series");
        expect(r.exitCode).toBe(0);
        expect(r.out).toContain(`[DRY RUN] 2 file(s) in ${dir}`);
        expect(r.out).toMatch(/Action: {2}encode {2}Profile: series {2}CRF: \d+/);
        expect(r.out).toMatch(/ffmpeg .*libx265/);
        expect(existsSync(join(dir, "Prestron-Encoded"))).toBe(false);
      });

      it("--json gives one entry per file with the ffmpeg args; --crf is applied", async () => {
        const r = await run("encode", dir, "--dry-run", "--json", "--crf", "30");
        const plans = JSON.parse(r.out) as {
          videoAction: string;
          crf: number;
          ffmpegArgs: string[];
        }[];
        expect(plans).toHaveLength(2);
        for (const p of plans) {
          expect(p.videoAction).toBe("encode");
          expect(p.crf).toBe(30);
          expect(p.ffmpegArgs).toContain("libx265");
        }
      });

      it("an empty folder is a no-op (text, json and --yes)", async () => {
        expect((await run("encode", empty, "--dry-run")).out).toContain("No video files found in:");
        expect((await run("encode", empty, "--dry-run", "--json")).out.trim()).toBe("[]");
        const y = await run("encode", empty, "--yes", "--no-banner");
        expect(y.exitCode).toBe(0);
        expect(y.out).toContain("No video files found in:");
      });

      it("an unreadable file is an error entry and exit 1 (dry run and real run)", async () => {
        const bad = await mkdtemp(join(tmpdir(), "prestron-cli-bad-"));
        try {
          await writeFile(join(bad, "broken.mkv"), "definitely not matroska");
          const t = await run("encode", bad, "--dry-run");
          expect(t.exitCode).toBe(1);
          expect(t.out).toContain("ERROR:");
          const j = await run("encode", bad, "--dry-run", "--json");
          expect(j.exitCode).toBe(1);
          expect((JSON.parse(j.out) as { error: string }[])[0]?.error).toBeTruthy();
          const y = await run("encode", bad, "--yes", "--no-banner");
          expect(y.exitCode).toBe(1);
          expect(y.out).toContain("SKIP (probe error): broken.mkv");
          expect(y.out).toContain("No encodable files found.");
        } finally {
          await rm(bad, { recursive: true, force: true });
        }
      });
    });

    describe("after a real encode", () => {
      beforeAll(async () => {
        const r = await run("encode", dir, "--yes", "--quiet", "--no-banner");
        if (r.exitCode !== 0) throw new Error(`encode failed (${String(r.exitCode)}):\n${r.out}`);
      }, 120000);

      it("wrote both outputs", async () => {
        const outs = (await readdir(join(dir, "Prestron-Encoded"))).filter((n) =>
          n.endsWith(".mkv"),
        );
        expect(outs).toHaveLength(2);
      });

      it("report prints text, json and csv, and writes to --output", async () => {
        expect((await run("report", dir)).out).toContain("Show.S01E01");
        const j = JSON.parse((await run("report", dir, "--format", "json")).out) as object;
        expect(j).toBeTypeOf("object");
        const csv = (await run("report", dir, "--format", "csv")).out;
        expect(csv.split("\n")[0]).toMatch(/,/);
        const file = join(home, "report.json");
        const w = await run("report", dir, "--format", "json", "--output", file);
        expect(w.out).toContain(`Report written to: ${file}`);
        expect(JSON.parse(await readFile(file, "utf8"))).toBeTypeOf("object");
      });

      it("report rejects an unknown --format with usage exit 2", async () => {
        const r = await run("report", dir, "--format", "xml");
        expect(r.exitCode).toBe(2);
      });

      it("verify passes both outputs (text and json)", async () => {
        const t = await run("verify", dir);
        expect(t.exitCode).toBe(0);
        expect(t.out).toContain("Verified 2 file(s): 2 ok, 0 problem(s).");
        const j = JSON.parse((await run("verify", dir, "--json")).out) as {
          checked: number;
          failed: number;
        };
        expect(j).toMatchObject({ checked: 2, failed: 0 });
      });

      it("resume --dry-run reports the finished batch as up to date (text and json)", async () => {
        const t = await run("resume", dir, "--dry-run");
        expect(t.out).toMatch(/0 job\(s\) would be re-queued, 2 up to date/);
        expect(t.out).toContain("Stored options:");
        const j = JSON.parse((await run("resume", dir, "--dry-run", "--json")).out) as {
          upToDate: number;
        };
        expect(j.upToDate).toBe(2);
      });

      it("verify flags a corrupted output and exits 1", async () => {
        const outDir = join(dir, "Prestron-Encoded");
        const name = (await readdir(outDir)).find((n) => n.endsWith(".mkv"));
        if (!name) throw new Error("no output");
        await writeFile(join(outDir, name), "corrupted");
        const r = await run("verify", dir);
        expect(r.exitCode).toBe(1);
        expect(r.out).toContain("1 problem(s)");
      });
    });
  },
  60000,
);
