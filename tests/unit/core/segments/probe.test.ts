import { describe, it, expect } from "vitest";
import { probeSegmentOrigin } from "../../../../src/core/segments/probe.js";
import type { ProcessRunner } from "../../../../src/core/ffmpeg/capabilities.js";

const plan = {
  sourceFile: "/m/Movie.ts",
  fpsModeFlag: "-vsync" as const,
  fpsModeValue: "passthrough" as const,
};

function fakeRunner(
  ffprobe: { stdout: string; exitCode?: number },
  ffmpeg: { stdout: string; exitCode?: number },
): { runner: ProcessRunner; calls: { binary: string; args: string[] }[] } {
  const calls: { binary: string; args: string[] }[] = [];
  return {
    calls,
    runner: {
      run(binary, args) {
        calls.push({ binary, args });
        const r = binary === "ffprobe" ? ffprobe : ffmpeg;
        return Promise.resolve({ stdout: r.stdout, stderr: "e", exitCode: r.exitCode ?? 0 });
      },
    },
  };
}

const PROBE = JSON.stringify({
  streams: [{ time_base: "1/90000" }],
  format: { start_time: "1.400000" },
  packets: [{ pts: 128_160, flags: "K__" }],
});

describe("probeSegmentOrigin", () => {
  it("combines the source's first frame time with its framecrc output timestamp", async () => {
    const { runner, calls } = fakeRunner(
      { stdout: PROBE },
      { stdout: "#tb 0: 1/12\n0,          0,          0,        1,    21600, 0x1\n" },
    );
    const o = await probeSegmentOrigin(runner, "ffprobe", "ffmpeg", plan, 3);
    expect(o).toEqual({ videoStartUs: 24_000, firstOutUs: 0 });
    const probeArgs = calls[0]?.args ?? [];
    expect(probeArgs.slice(probeArgs.indexOf("-select_streams"), -1)).toEqual(
      expect.arrayContaining(["-select_streams", "3", "-read_intervals", "%+#32"]),
    );
    const ff = calls[1]?.args.join(" ") ?? "";
    // Same mapping and fps mode as the segment encode (here the pre-5.1 -vsync flag).
    expect(ff).toContain("-i /m/Movie.ts -map 0:V:0 -an -sn -dn -vsync passthrough");
    expect(ff).toContain("-frames:v 1 -f framecrc -");
  });

  it("throws when either timestamp cannot be determined", async () => {
    await expect(
      probeSegmentOrigin(
        fakeRunner({ stdout: "", exitCode: 1 }, { stdout: "" }).runner,
        "ffprobe",
        "ffmpeg",
        plan,
        undefined,
      ),
    ).rejects.toThrow(/first-frame scan/);
    await expect(
      probeSegmentOrigin(
        fakeRunner({ stdout: PROBE }, { stdout: "", exitCode: 1 }).runner,
        "ffprobe",
        "ffmpeg",
        plan,
        undefined,
      ),
    ).rejects.toThrow(/first-frame timestamp/);
    await expect(
      probeSegmentOrigin(
        fakeRunner({ stdout: JSON.stringify({ streams: [], packets: [] }) }, { stdout: "" }).runner,
        "ffprobe",
        "ffmpeg",
        plan,
        undefined,
      ),
    ).rejects.toThrow(/no video packet/);
  });
});
