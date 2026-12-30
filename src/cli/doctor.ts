/**
 * `prestron doctor [--json] [--path <dir>] [--db <path>]` — environment health check.
 *
 * Reports ffmpeg/ffprobe path and version, the encoders Prestron needs (with an
 * install hint for this OS), journal DB location and writability, state/data
 * directory permissions, free disk space for a target path and the Node version.
 *
 * Read-only: nothing is created (the journal path is computed, not opened).
 * Exit code 0 when every check is "ok" or "warn", 1 when any check fails.
 */

import { Command } from "commander";
import { constants } from "node:fs";
import { access, readFile, stat, statfs } from "node:fs/promises";
import { delimiter, isAbsolute, join, resolve } from "node:path";

import {
  isSupportedVersion,
  MIN_FFMPEG_MAJOR,
  MIN_FFMPEG_MINOR,
  parseVersion,
  type FfmpegVersion,
  type ProcessRunner,
} from "../core/ffmpeg/capabilities.js";
import { nearestExistingAncestor } from "../core/ffmpeg/diskSpace.js";
import { shortExecaRunner } from "../platform/execaRunner.js";
import { getXdgPaths } from "../platform/xdg.js";
import { binariesFromCommand, type Binaries } from "./binaries.js";
import { formatBytes } from "./format.js";
import { EXIT_FAILURES, ExitError } from "./errors.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type CheckStatus = "ok" | "warn" | "fail";

export interface DoctorCheck {
  id: string;
  label: string;
  status: CheckStatus;
  detail: string;
  /** What to do about a warn/fail. */
  hint?: string | undefined;
}

export interface DoctorReport {
  healthy: boolean;
  platform: string;
  distro: string | null;
  ffmpeg: { path: string | null; version: string | null };
  ffprobe: { path: string | null; version: string | null };
  encoders: Record<string, boolean>;
  journalDbPath: string;
  stateDir: string;
  dataDir: string;
  diskPath: string;
  freeBytes: number | null;
  nodeVersion: string;
  checks: DoctorCheck[];
}

export interface DoctorDeps {
  runner: ProcessRunner;
  bins: Binaries;
  env: Record<string, string | undefined>;
  platform: string;
  /** e.g. "22.13.1" (process.versions.node). */
  nodeVersion: string;
  /** Contents of /etc/os-release, or null when unavailable. */
  osRelease: string | null;
  journalDbPath: string;
  stateDir: string;
  dataDir: string;
  /** Path whose filesystem free space is reported. */
  diskPath: string;
}

/** Minimum Node version; keep in sync with package.json "engines". */
export const MIN_NODE = { major: 22, minor: 13 } as const;

/** Encoders the kind presets need. */
export const REQUIRED_ENCODERS = [
  { name: "libx265", type: "V", usedBy: "all video kinds (HEVC)" },
  { name: "libopus", type: "A", usedBy: "music (Opus, default)" },
  { name: "flac", type: "A", usedBy: "music (FLAC archive)" },
  { name: "aac", type: "A", usedBy: "music (AAC .m4a)" },
  { name: "libmp3lame", type: "A", usedBy: "music (MP3)" },
] as const;

/** Below this much free space the disk check warns. */
export const LOW_DISK_BYTES = 5 * 1024 ** 3;

// ---------------------------------------------------------------------------
// Helpers (exported for tests)
// ---------------------------------------------------------------------------

/** Distro id from /etc/os-release ("fedora", "ubuntu", ...), using ID_LIKE as a fallback family. */
export function parseDistro(osRelease: string | null): { id: string | null; like: string[] } {
  if (!osRelease) return { id: null, like: [] };
  const field = (name: string): string | null => {
    const m = new RegExp(`^${name}=("?)([^"\\n]*)\\1\\s*$`, "m").exec(osRelease);
    return m?.[2]?.trim().toLowerCase() ?? null;
  };
  const like = (field("ID_LIKE") ?? "").split(/\s+/).filter(Boolean);
  return { id: field("ID"), like };
}

/** Install hint for a full-featured ffmpeg on this OS. */
export function ffmpegInstallHint(platform: string, osRelease: string | null): string {
  if (platform === "darwin") return "brew install ffmpeg";
  if (platform === "win32") return "winget install Gyan.FFmpeg";
  const { id, like } = parseDistro(osRelease);
  const is = (d: string): boolean => id === d || like.includes(d);
  if (is("fedora") || is("rhel")) {
    return (
      "Enable RPM Fusion (https://rpmfusion.org/Configuration), then: " +
      "sudo dnf swap ffmpeg-free ffmpeg --allowerasing (Fedora's ffmpeg-free lacks libx265; " +
      "use sudo dnf install ffmpeg if none is installed)"
    );
  }
  if (is("ubuntu") || is("debian")) return "sudo apt update && sudo apt install ffmpeg";
  if (is("arch")) return "sudo pacman -S ffmpeg";
  if (is("opensuse") || is("suse")) {
    return "Add the Packman repository, then: sudo zypper install --allow-vendor-change ffmpeg";
  }
  return "Install an FFmpeg build with libx265, libopus and libmp3lame (e.g. a static build from https://ffmpeg.org/download.html)";
}

/** True when `name` appears as an encoder of `type` (V/A/S) in `ffmpeg -encoders` output. */
export function hasEncoder(encodersOutput: string, type: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^\\s*${type}[^ ]* ${escaped}\\b`, "m").test(encodersOutput);
}

/** Parse "ffprobe version X ..." the same way as ffmpeg. */
export function parseProbeVersion(out: string): FfmpegVersion | null {
  return parseVersion(out.replace(/^ffprobe version/m, "ffmpeg version"));
}

/** Compare a "major.minor.patch" Node version against MIN_NODE. */
export function nodeVersionOk(v: string): boolean {
  const m = /^v?(\d+)\.(\d+)/.exec(v);
  if (!m) return false;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  return major > MIN_NODE.major || (major === MIN_NODE.major && minor >= MIN_NODE.minor);
}

async function isExecutable(p: string): Promise<boolean> {
  try {
    const s = await stat(p);
    if (!s.isFile()) return false;
    await access(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Resolve a binary name the way a shell would (PATH lookup); explicit paths are checked directly. */
export async function resolveOnPath(
  bin: string,
  env: Record<string, string | undefined>,
  platform: string,
): Promise<string | null> {
  if (isAbsolute(bin) || bin.includes("/") || bin.includes("\\")) {
    const p = resolve(bin);
    return (await isExecutable(p)) ? p : null;
  }
  const exts =
    platform === "win32" ? (env["PATHEXT"] ?? ".EXE;.CMD;.BAT").split(";").concat([""]) : [""];
  const sep = platform === "win32" ? ";" : delimiter;
  for (const dir of (env["PATH"] ?? "").split(sep).filter(Boolean)) {
    for (const ext of exts) {
      const candidate = join(dir, bin + ext);
      if (await isExecutable(candidate)) return candidate;
    }
  }
  return null;
}

async function canWrite(p: string): Promise<boolean> {
  try {
    await access(p, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

function modeString(mode: number): string {
  return (mode & 0o777).toString(8).padStart(3, "0");
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

async function checkBinary(
  kind: "ffmpeg" | "ffprobe",
  binary: string,
  deps: DoctorDeps,
  hint: string,
): Promise<{ check: DoctorCheck; path: string | null; version: FfmpegVersion | null }> {
  const path = await resolveOnPath(binary, deps.env, deps.platform);
  const envVar = kind === "ffmpeg" ? "PRESTRON_FFMPEG" : "PRESTRON_FFPROBE";
  let out: string;
  try {
    const r = await deps.runner.run(binary, ["-version"]);
    out = r.stdout || r.stderr;
    if (r.exitCode !== 0 && !out) throw new Error(`exit code ${String(r.exitCode)}`);
  } catch (err) {
    return {
      path,
      version: null,
      check: {
        id: kind,
        label: kind,
        status: "fail",
        detail: `"${binary}" could not be run: ${err instanceof Error ? err.message : String(err)}`,
        hint: `${hint} (or point --${kind}-path / ${envVar} at a working binary)`,
      },
    };
  }
  const version = kind === "ffmpeg" ? parseVersion(out) : parseProbeVersion(out);
  const where = path ?? binary;
  if (!version) {
    return {
      path,
      version: null,
      check: {
        id: kind,
        label: kind,
        status: "fail",
        detail: `${where}: could not parse the version from "${out.split("\n")[0] ?? ""}"`,
        hint,
      },
    };
  }
  if (!isSupportedVersion(version)) {
    return {
      path,
      version,
      check: {
        id: kind,
        label: kind,
        status: "fail",
        detail: `${where}: version ${version.raw} is older than ${String(MIN_FFMPEG_MAJOR)}.${String(MIN_FFMPEG_MINOR)}`,
        hint,
      },
    };
  }
  return {
    path,
    version,
    check: { id: kind, label: kind, status: "ok", detail: `${where} (version ${version.raw})` },
  };
}

async function checkEncoders(
  deps: DoctorDeps,
  hint: string,
): Promise<{ checks: DoctorCheck[]; encoders: Record<string, boolean> }> {
  const encoders: Record<string, boolean> = {};
  let out: string;
  try {
    const r = await deps.runner.run(deps.bins.ffmpegPath, ["-hide_banner", "-encoders"]);
    out = r.stdout || r.stderr;
  } catch (err) {
    for (const e of REQUIRED_ENCODERS) encoders[e.name] = false;
    return {
      encoders,
      checks: [
        {
          id: "encoders",
          label: "encoders",
          status: "fail",
          detail: `could not list encoders: ${err instanceof Error ? err.message : String(err)}`,
          hint,
        },
      ],
    };
  }
  const checks = REQUIRED_ENCODERS.map((e): DoctorCheck => {
    const present = hasEncoder(out, e.type, e.name);
    encoders[e.name] = present;
    return present
      ? { id: `encoder:${e.name}`, label: e.name, status: "ok", detail: `present (${e.usedBy})` }
      : {
          id: `encoder:${e.name}`,
          label: e.name,
          status: "fail",
          detail: `missing (needed by ${e.usedBy})`,
          hint,
        };
  });
  return { checks, encoders };
}

async function checkJournal(dbPath: string): Promise<DoctorCheck> {
  const label = "journal DB";
  if (await exists(dbPath)) {
    try {
      await access(dbPath, constants.R_OK | constants.W_OK);
    } catch {
      return {
        id: "journal",
        label,
        status: "fail",
        detail: `${dbPath} exists but is not readable and writable`,
        hint: `Fix the permissions (chmod u+rw "${dbPath}") or set PRESTRON_DB_PATH`,
      };
    }
    return { id: "journal", label, status: "ok", detail: `${dbPath} (writable)` };
  }
  const ancestor = await nearestExistingAncestor(dbPath);
  if (await canWrite(ancestor)) {
    return {
      id: "journal",
      label,
      status: "ok",
      detail: `${dbPath} (not created yet; ${ancestor} is writable)`,
    };
  }
  return {
    id: "journal",
    label,
    status: "fail",
    detail: `${dbPath} cannot be created: ${ancestor} is not writable`,
    hint: "Set PRESTRON_DB_PATH (or --db) to a writable location",
  };
}

async function checkDir(id: string, label: string, dir: string): Promise<DoctorCheck> {
  let s;
  try {
    s = await stat(dir);
  } catch {
    const ancestor = await nearestExistingAncestor(dir);
    return (await canWrite(ancestor))
      ? { id, label, status: "ok", detail: `${dir} (not created yet; ${ancestor} is writable)` }
      : {
          id,
          label,
          status: "fail",
          detail: `${dir} cannot be created: ${ancestor} is not writable`,
          hint: "Check the XDG_* environment variables and HOME permissions",
        };
  }
  if (!s.isDirectory()) {
    return {
      id,
      label,
      status: "fail",
      detail: `${dir} exists but is not a directory`,
      hint: `Remove or rename "${dir}"`,
    };
  }
  if (!(await canWrite(dir))) {
    return {
      id,
      label,
      status: "fail",
      detail: `${dir} is not writable (mode ${modeString(s.mode)})`,
      hint: `chmod u+rwx "${dir}"`,
    };
  }
  if ((s.mode & 0o022) !== 0) {
    return {
      id,
      label,
      status: "warn",
      detail: `${dir} is group/world-writable (mode ${modeString(s.mode)})`,
      hint: `chmod 700 "${dir}"`,
    };
  }
  return { id, label, status: "ok", detail: `${dir} (mode ${modeString(s.mode)})` };
}

async function checkDisk(path: string): Promise<{ check: DoctorCheck; freeBytes: number | null }> {
  const label = "disk space";
  try {
    const target = await nearestExistingAncestor(path);
    const fs = await statfs(target);
    const free = fs.bavail * fs.bsize;
    if (free < LOW_DISK_BYTES) {
      return {
        freeBytes: free,
        check: {
          id: "disk",
          label,
          status: "warn",
          detail: `${formatBytes(free)} free at ${target}`,
          hint: `Less than ${formatBytes(LOW_DISK_BYTES)} free; encodes need room for the output next to the source`,
        },
      };
    }
    return {
      freeBytes: free,
      check: { id: "disk", label, status: "ok", detail: `${formatBytes(free)} free at ${target}` },
    };
  } catch (err) {
    return {
      freeBytes: null,
      check: {
        id: "disk",
        label,
        status: "warn",
        detail: `could not query free space for ${path}: ${err instanceof Error ? err.message : String(err)}`,
      },
    };
  }
}

function checkNode(v: string): DoctorCheck {
  const want = `>=${String(MIN_NODE.major)}.${String(MIN_NODE.minor)}`;
  return nodeVersionOk(v)
    ? { id: "node", label: "node", status: "ok", detail: `v${v.replace(/^v/, "")} (${want})` }
    : {
        id: "node",
        label: "node",
        status: "fail",
        detail: `v${v.replace(/^v/, "")} does not satisfy ${want}`,
        hint: `Install Node ${want} (node:sqlite is required for the journal)`,
      };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export async function runDoctor(deps: DoctorDeps): Promise<DoctorReport> {
  const hint = ffmpegInstallHint(deps.platform, deps.osRelease);
  const ff = await checkBinary("ffmpeg", deps.bins.ffmpegPath, deps, hint);
  const fp = await checkBinary("ffprobe", deps.bins.ffprobePath, deps, hint);
  const enc: Awaited<ReturnType<typeof checkEncoders>> =
    ff.check.status === "fail" && ff.version === null
      ? {
          encoders: Object.fromEntries(REQUIRED_ENCODERS.map((e) => [e.name, false])),
          checks: [
            {
              id: "encoders",
              label: "encoders",
              status: "fail",
              detail: "not checked (ffmpeg is not usable)",
              hint,
            },
          ],
        }
      : await checkEncoders(deps, hint);
  const disk = await checkDisk(deps.diskPath);

  const checks: DoctorCheck[] = [
    ff.check,
    fp.check,
    ...enc.checks,
    await checkJournal(deps.journalDbPath),
    await checkDir("stateDir", "state dir", deps.stateDir),
    await checkDir("dataDir", "data dir", deps.dataDir),
    disk.check,
    checkNode(deps.nodeVersion),
  ];
  const distro = parseDistro(deps.osRelease).id;
  return {
    healthy: checks.every((c) => c.status !== "fail"),
    platform: deps.platform,
    distro,
    ffmpeg: { path: ff.path, version: ff.version?.raw ?? null },
    ffprobe: { path: fp.path, version: fp.version?.raw ?? null },
    encoders: enc.encoders,
    journalDbPath: deps.journalDbPath,
    stateDir: deps.stateDir,
    dataDir: deps.dataDir,
    diskPath: deps.diskPath,
    freeBytes: disk.freeBytes,
    nodeVersion: deps.nodeVersion,
    checks,
  };
}

const MARK: Record<CheckStatus, string> = { ok: "ok  ", warn: "WARN", fail: "FAIL" };

export function formatDoctor(r: DoctorReport): string {
  const width = Math.max(...r.checks.map((c) => c.label.length));
  const lines: string[] = ["Prestron doctor", ""];
  for (const c of r.checks) {
    lines.push(`[${MARK[c.status]}] ${c.label.padEnd(width)}  ${c.detail}`);
    if (c.hint && c.status !== "ok") lines.push(`       ${" ".repeat(width)}  -> ${c.hint}`);
  }
  const fails = r.checks.filter((c) => c.status === "fail").length;
  const warns = r.checks.filter((c) => c.status === "warn").length;
  lines.push("");
  lines.push(
    r.healthy
      ? `Healthy${warns > 0 ? ` (${String(warns)} warning(s))` : ""}.`
      : `${String(fails)} problem(s) found${warns > 0 ? `, ${String(warns)} warning(s)` : ""}.`,
  );
  return lines.join("\n");
}

/** Journal DB path without creating anything (same precedence as the journal itself). */
export function journalDbPathFor(
  custom: string | undefined,
  env: Record<string, string | undefined>,
  dataDir: string,
): string {
  if (custom) return resolve(custom);
  const e = env["PRESTRON_DB_PATH"];
  if (e) return resolve(e);
  return join(dataDir, "journal.db");
}

async function readOsRelease(platform: string): Promise<string | null> {
  if (platform !== "linux") return null;
  for (const p of ["/etc/os-release", "/usr/lib/os-release"]) {
    try {
      return await readFile(p, "utf8");
    } catch {
      /* try next */
    }
  }
  return null;
}

export function makeDoctorCommand(): Command {
  return new Command("doctor")
    .description("Check ffmpeg, encoders, journal, permissions and disk space (read-only)")
    .option("--json", "Output JSON")
    .option("--path <dir>", "Report free disk space for this path", ".")
    .option("--db <path>", "Custom journal DB path")
    .option("--ffmpeg-path <path>", "Override ffmpeg binary path (env: PRESTRON_FFMPEG)")
    .option("--ffprobe-path <path>", "Override ffprobe binary path (env: PRESTRON_FFPROBE)")
    .action(async (opts: { json?: boolean; path: string; db?: string }, command: Command) => {
      const xdg = getXdgPaths();
      const report = await runDoctor({
        runner: shortExecaRunner,
        bins: binariesFromCommand(command),
        env: process.env,
        platform: process.platform,
        nodeVersion: process.versions.node,
        osRelease: await readOsRelease(process.platform),
        journalDbPath: journalDbPathFor(opts.db, process.env, xdg.data),
        stateDir: xdg.log,
        dataDir: xdg.data,
        diskPath: resolve(opts.path),
      });
      console.log(opts.json ? JSON.stringify(report, null, 2) : formatDoctor(report));
      if (!report.healthy) throw new ExitError(EXIT_FAILURES, "");
    });
}
