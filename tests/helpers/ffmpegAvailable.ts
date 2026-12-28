/**
 * Shared detection of a usable ffmpeg/ffprobe for tests that spawn the real binaries.
 *
 * Returns false (so callers can `describe.skipIf(!usable)` / `ctx.skip()`) when the tools or
 * the requested encoders are missing. When PRESTRON_REQUIRE_FFMPEG=1 a missing tool is a hard
 * failure instead, so CI jobs that install ffmpeg can never silently skip.
 */
import { spawnSync } from "node:child_process";

export interface FfmpegRequirements {
  /** Encoder names that must appear in `ffmpeg -encoders` (e.g. "libopus", "flac"). */
  encoders?: readonly string[];
}

function probe(): { ok: boolean; encoders: string } {
  const ff = spawnSync("ffmpeg", ["-hide_banner", "-encoders"], { encoding: "utf8" });
  if (ff.error || ff.status !== 0) return { ok: false, encoders: "" };
  const fp = spawnSync("ffprobe", ["-version"], { encoding: "utf8" });
  if (fp.error || fp.status !== 0) return { ok: false, encoders: "" };
  return { ok: true, encoders: ff.stdout };
}

export function ffmpegUsable(req: FfmpegRequirements = {}): boolean {
  const { ok, encoders } = probe();
  const missing = !ok
    ? ["ffmpeg/ffprobe"]
    : (req.encoders ?? []).filter((e) => !new RegExp(`\\b${e}\\b`).test(encoders));
  if (missing.length === 0) return true;
  if (process.env["PRESTRON_REQUIRE_FFMPEG"] === "1") {
    throw new Error(
      `PRESTRON_REQUIRE_FFMPEG=1 but required ffmpeg capability is missing: ${missing.join(", ")}`,
    );
  }
  return false;
}
