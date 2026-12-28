/**
 * End-to-end music kind through the CLI flow with real ffmpeg (generated sine FLAC).
 * Skipped when ffmpeg/ffprobe or the libopus/flac encoders are unavailable. libx265 is NOT needed.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { mkdtemp, mkdir, rm, readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

vi.mock("../../../src/cli/getCapabilities.js", () => ({
  getCapabilities: vi.fn(() =>
    Promise.resolve({
      version: { major: 7, minor: 0, patch: 0, raw: "7.0" },
      hasLibx265: false,
      fpsModeFlag: "-fps_mode",
      fpsModeValue: "passthrough",
    }),
  ),
}));

import { createSqliteJournalStore } from "../../../src/core/jobs/sqliteJournalStore.js";
import { runEncodeFlow, makeEncodeCommand } from "../../../src/cli/encode.js";
import { verifyFolder } from "../../../src/cli/verify.js";
import { _resetForTesting } from "../../../src/platform/signals.js";
import type { FfmpegCapabilities } from "../../../src/core/ffmpeg/capabilities.js";

function hasTool(): boolean {
  try {
    const enc = execFileSync("ffmpeg", ["-hide_banner", "-encoders"], { encoding: "utf8" });
    execFileSync("ffprobe", ["-version"], { stdio: "ignore" });
    return enc.includes("libopus") && /\bflac\b/.test(enc);
  } catch {
    return false;
  }
}
const usable = hasTool();
const bins = { ffmpegPath: "ffmpeg", ffprobePath: "ffprobe" };
const caps: FfmpegCapabilities = {
  version: { major: 7, minor: 0, patch: 0, raw: "7.0" },
  hasLibx265: false,
  fpsModeFlag: "-fps_mode",
  fpsModeValue: "passthrough",
} as unknown as FfmpegCapabilities;

let root: string;
let stateHome: string;

beforeAll(async () => {
  if (!usable) return;
  stateHome = await mkdtemp(join(tmpdir(), "prestron-music-xdg-"));
  process.env["XDG_STATE_HOME"] = stateHome;
  process.env["XDG_DATA_HOME"] = stateHome;
  root = await mkdtemp(join(tmpdir(), "prestron-music-"));
  await mkdir(join(root, "Album"));
  const cover = join(root, "cover.png");
  execFileSync("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=red:s=64x64",
    "-frames:v",
    "1",
    "-y",
    cover,
  ]);
  execFileSync("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:duration=2",
    "-i",
    cover,
    "-map",
    "0:a",
    "-map",
    "1:v",
    "-c:a",
    "flac",
    "-c:v",
    "copy",
    "-disposition:v",
    "attached_pic",
    "-metadata",
    "title=Tone",
    "-metadata",
    "artist=Tester",
    "-y",
    join(root, "Album", "tone.flac"),
  ]);
  await rm(cover);
});

afterAll(async () => {
  if (!usable) return;
  await rm(root, { recursive: true, force: true });
  await rm(stateHome, { recursive: true, force: true });
});

describe.skipIf(!usable)("prestron encode --kind music (real ffmpeg)", () => {
  it("dry-run reports an audio-only plan and the Opus cover-art warning", async () => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
      lines.push(a.join(" "));
    });
    try {
      await makeEncodeCommand().parseAsync(
        ["node", "x", root, "--dry-run", "--json", "--kind", "music"],
        { from: "node" },
      );
    } finally {
      spy.mockRestore();
    }
    const out = JSON.parse(lines.join("\n")) as {
      mediaClass: string;
      videoAction: string;
      outputFile: string;
      warnings: string[];
      ffmpegArgs: string[];
    }[];
    expect(out).toHaveLength(1);
    const r = out[0];
    expect(r?.mediaClass).toBe("audio");
    expect(r?.videoAction).toBe("none");
    expect(r?.outputFile.endsWith(".opus")).toBe(true);
    expect(r?.warnings.some((w) => /cover art/i.test(w))).toBe(true);
    expect(r?.ffmpegArgs).toContain("libopus");
    expect(r?.ffmpegArgs).not.toContain("libx265");
  });

  it("plans, encodes, verifies and promotes a FLAC to Opus, and verify re-checks it", async () => {
    _resetForTesting();
    const dbPath = join(stateHome, "journal.db");
    const store = createSqliteJournalStore(dbPath);
    const out: string[] = [];
    const err: string[] = [];
    const code = await runEncodeFlow({
      dir: root,
      raw: { kind: "music" },
      flags: { json: false, quiet: false, banner: false, verbose: true },
      bins,
      openStore: () => store,
      out: (s) => out.push(s),
      err: (s) => err.push(s),
      isTty: false,
      caps,
    });
    expect(code, [...out, ...err].join("\n")).toBe(0);
    expect(out.join("\n")).toMatch(/cover art/i);
    const files = await readdir(join(root, "Album", "Prestron-Encoded"));
    expect(files.filter((f) => f.endsWith(".opus"))).toHaveLength(1);
    expect(files.some((f) => f.endsWith(".part"))).toBe(false);
    const outFile = join(
      root,
      "Album",
      "Prestron-Encoded",
      files.find((f) => f.endsWith(".opus")) ?? "",
    );
    expect((await stat(outFile)).size).toBeGreaterThan(0);

    const verifyStore = createSqliteJournalStore(dbPath);
    const entries = await verifyFolder(verifyStore, root, bins).finally(() => {
      verifyStore.close();
    });
    expect(entries).toHaveLength(1);
    expect(entries[0]?.status).toBe("ok");
    expect(entries[0]?.output?.endsWith(".opus")).toBe(true);
  });
});
