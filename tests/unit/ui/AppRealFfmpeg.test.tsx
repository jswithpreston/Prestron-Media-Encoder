/**
 * App session with real ffmpeg/ffprobe on tiny generated clips:
 * scan -> /analyze -> /files -> /info -> /encode (panel) -> results -> /report
 * -> /status -> /verify -> /resume. Skips when ffmpeg is missing (CI sets
 * PRESTRON_REQUIRE_FFMPEG=1 so it can never silently skip there).
 */
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import React from "react";
import { render } from "ink-testing-library";
import { execFileSync } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ffmpegUsable } from "../../helpers/ffmpegAvailable.js";
import { patchInkStdin, keyboard, waitForFrame, tick, KEY } from "../../helpers/ink.js";

vi.mock("../../../src/platform/terminal.js", () => ({
  restoreTerminal: vi.fn(),
  enableMouse: vi.fn(),
  disableMouse: vi.fn(),
  hideCursor: vi.fn(),
  showCursor: vi.fn(),
}));

import { App } from "../../../src/ui/App.js";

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

let home: string;
let dir: string;
const savedEnv: Record<string, string | undefined> = {};

describe.skipIf(!usable)("App with real ffmpeg", () => {
  beforeAll(async () => {
    patchInkStdin();
    home = await mkdtemp(join(tmpdir(), "prestron-appff-home-"));
    for (const k of ["XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME"]) {
      savedEnv[k] = process.env[k];
      process.env[k] = join(home, k.toLowerCase());
    }
    dir = await mkdtemp(join(tmpdir(), "prestron-appff-"));
    makeClip(join(dir, "Show.S01E01.mkv"), 2);
    makeClip(join(dir, "Show.S01E02.mkv"), 2);
  });

  afterAll(async () => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) Reflect.deleteProperty(process.env, k);
      else process.env[k] = v;
    }
    await rm(home, { recursive: true, force: true });
    await rm(dir, { recursive: true, force: true });
  });

  it("scans, plans, encodes, reports and verifies a folder end to end", async () => {
    const r = render(<App rootDir={dir} version="0.0.0-test" mouseEnabled={false} />);
    const kb = keyboard(r.stdin, 200);
    // Startup card lists the probed files.
    await waitForFrame(r.lastFrame, (f) => f.includes("Show.S01E02.mkv"), 20000);

    kb.write("/analyze\r");
    await waitForFrame(r.lastFrame, (f) => f.includes("File Analysis & Plans (2 files)"));
    expect(r.lastFrame()).toMatch(/CRF \d+/);

    kb.write("/files\r");
    await waitForFrame(r.lastFrame, (f) => f.includes("Files Browser (2 files)"));
    await tick(200);
    await kb.press(KEY.down, KEY.up, KEY.escape);

    // Closing /info returns to the files browser; a second Esc closes that.
    kb.write("/info 2\r");
    await tick(200);
    await kb.press(KEY.escape, KEY.escape);
    kb.write("/info E01\r");
    await tick(200);
    await kb.press(KEY.escape, KEY.escape);
    kb.write("/info nomatch\r");
    await waitForFrame(r.lastFrame, (f) => f.includes('No file matching "nomatch"'));
    kb.write("/info\r");
    await tick(200);
    await kb.press(KEY.escape, KEY.escape);

    // Report before any encode.
    kb.write("/report\r");
    await waitForFrame(r.lastFrame, (f) => f.includes("No encoding jobs have been executed yet"));

    // Encode panel: toggle all off and on, move, confirm, back out of the
    // confirm step once, then confirm for real.
    kb.write("/encode\r");
    await waitForFrame(r.lastFrame, (f) => f.includes("Select Files to Encode"));
    await tick(200);
    await kb.press("a", "a", "j", "k", KEY.space, KEY.space, KEY.enter, "n", KEY.enter, "y");
    await waitForFrame(r.lastFrame, (f) => f.includes("(2 files selected)"), 10000);
    await waitForFrame(r.lastFrame, (f) => (f.match(/\[✔\]/g)?.length ?? 0) >= 2, 120000);

    kb.write("/status\r");
    await waitForFrame(r.lastFrame, (f) => f.includes("Done: 2"));
    expect(r.lastFrame()).toContain("Failed: 0");
    // The report now lists the session's results instead of "no jobs yet".
    const mentions = (f: string | undefined) => (f ?? "").split("Show.S01E02.mkv").length;
    const before = mentions(r.lastFrame());
    kb.write("/report\r");
    await waitForFrame(r.lastFrame, (f) => mentions(f) > before);

    const outDir = join(dir, "Prestron-Encoded");
    expect(existsSync(outDir)).toBe(true);
    expect((await readdir(outDir)).filter((n) => n.endsWith(".mkv"))).toHaveLength(2);

    kb.write("/verify\r");
    await waitForFrame(
      r.lastFrame,
      (f) => f.includes("Output Verification (2 files, 0 problem(s))"),
      60000,
    );

    kb.write("/resume\r");
    await waitForFrame(r.lastFrame, (f) => f.includes("> /resume"));
    await tick(200);

    r.unmount();
  }, 180000);

  it("/calibrate runs a sample encode and reports the outcome", async () => {
    const r = render(<App rootDir={dir} version="0.0.0-test" mouseEnabled={false} />);
    const kb = keyboard(r.stdin, 200);
    await waitForFrame(r.lastFrame, (f) => f.includes("Show.S01E02.mkv"), 20000);
    kb.write("/calibrate\r");
    await waitForFrame(
      r.lastFrame,
      // The clip is shorter than the sample window, so either outcome is valid; what
      // matters is that the session reports it instead of hanging.
      (f) => f.includes("Calibration Completed") || f.includes("Calibration sample failed"),
      60000,
    );
    r.unmount();
  }, 90000);
});
