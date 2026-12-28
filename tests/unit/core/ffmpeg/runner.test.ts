import { describe, it, expect } from "vitest";
import { runEncode } from "../../../../src/core/ffmpeg/runner.js";
import { ffmpegUsable } from "../../../helpers/ffmpegAvailable.js";

const realFfmpeg = ffmpegUsable();

describe("runEncode", () => {
  it.skipIf(!realFfmpeg)(
    "fails gracefully with non-zero exit code when given invalid arguments",
    async () => {
      const result = await runEncode(["-invalid_flag_xyz", "/tmp/non-existent.part"], {
        ffmpegBinary: "ffmpeg",
      });
      expect(result.ok).toBe(false);
      expect(result.exitCode).not.toBe(0);
      expect(result.error).toBeDefined();
    },
  );

  it("fails when binary does not exist", async () => {
    const result = await runEncode(["-version", "/tmp/test.part"], {
      ffmpegBinary: "non_existent_ffmpeg_binary_xyz",
    });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/ENOENT|not recognized/);
  });
});

// ---------------------------------------------------------------------------
// CORE-M3 / CORE-M4
// ---------------------------------------------------------------------------

import { extractErrorLines } from "../../../../src/core/ffmpeg/runner.js";

describe("runEncode — abort handling (CORE-M3)", () => {
  it("does not start ffmpeg when the signal is already aborted", async () => {
    const ac = new AbortController();
    ac.abort();
    let started = false;
    const result = await runEncode(["-version", "/tmp/never.part"], {
      signal: ac.signal,
      ffmpegBinary: "ffmpeg",
      onChildStart: () => {
        started = true;
      },
    });
    expect(started).toBe(false);
    expect(result.ok).toBe(false);
    expect(result.aborted).toBe(true);
  });

  it.skipIf(!realFfmpeg)("resolves only after the child exited when aborted mid-run", async () => {
    const ac = new AbortController();
    const out = `/tmp/prestron-abort-${String(Date.now())}.part`;
    const p = runEncode(
      ["-hide_banner", "-re", "-f", "lavfi", "-i", "testsrc=d=600:s=64x64:r=5", "-f", "null", out],
      {
        signal: ac.signal,
        killGraceMs: 2000,
        onChildStart: () => {
          setTimeout(() => {
            ac.abort();
          }, 300);
        },
      },
    );
    const result = await p;
    expect(result.ok).toBe(false);
    expect(result.aborted).toBe(true);
    expect(result.durationMs).toBeLessThan(10_000);
  });
});

describe("extractErrorLines (CORE-M4)", () => {
  it("returns real error lines instead of stats lines", () => {
    const tail = [
      "frame=  100 fps= 25 q=28.0 size=  1024kB time=00:00:04.00 bitrate=2000kbits/s",
      "[matroska @ 0x1] Could not write header",
      "Error initializing output stream 0:2 -- Subtitle codec 94213 is not supported",
      "frame=  101 fps= 25 q=28.0 size=  1024kB",
    ].join("\n");
    const r = extractErrorLines(tail);
    expect(r).toContain("Could not write header");
    expect(r).toContain("Error initializing output stream");
    expect(r).not.toContain("frame=");
  });

  it("falls back to the tail when no line looks like an error", () => {
    expect(extractErrorLines("hello\nworld")).toBe("hello\nworld");
  });

  it.skipIf(!realFfmpeg)("surfaces the real ffmpeg error from a failing run", async () => {
    const r = await runEncode(
      ["-hide_banner", "-i", "/nonexistent/in.mkv", "/tmp/prestron-err.part"],
      {},
    );
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/No such file|nonexistent/i);
  });
});
