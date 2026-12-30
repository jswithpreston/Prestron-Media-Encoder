/**
 * The disk preflight must count the final-mux peak of a segmented encode:
 * segment files and the joined output exist together (~2x the output).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const calls: { dir: string; bytes: number }[] = [];
vi.mock("../../../src/core/ffmpeg/diskSpace.js", () => ({
  checkDiskSpace: vi.fn((dir: string, bytes: number) => {
    calls.push({ dir, bytes });
    return Promise.resolve({ available: true, message: `ok ${dir}` });
  }),
}));

const { checkDiskPerOutputDir } = await import("../../../src/cli/batchRunner.js");
type RunFile = Parameters<typeof checkDiskPerOutputDir>[0][number];

const GB = 1024 ** 3;
function file(dir: string, sizeGb: number, durationSecs: number, videoAction = "encode"): RunFile {
  return {
    plan: { estimatedOutputDir: dir, videoAction, mediaClass: "video" },
    mediaInfo: { durationSecs, mediaClass: "video" },
    sourceSizeBytes: sizeGb * GB,
    sourceMtimeMs: 0,
  } as unknown as RunFile;
}

beforeEach(() => {
  calls.length = 0;
});

describe("checkDiskPerOutputDir with segmented encodes", () => {
  it("adds the largest segmented source once per directory (auto: > 20 min)", async () => {
    await checkDiskPerOutputDir([
      file("/a", 4, 7200), // movie: segmented
      file("/a", 6, 7200), // bigger movie: segmented, sets the peak
      file("/a", 1, 600), // short clip: not segmented
    ]);
    expect(calls).toEqual([{ dir: "/a", bytes: (4 + 6 + 1 + 6) * GB }]);
  });

  it("adds nothing when resumable is off or the plan is a copy", async () => {
    await checkDiskPerOutputDir([file("/b", 4, 7200)], false);
    await checkDiskPerOutputDir([file("/c", 4, 7200, "copy")]);
    expect(calls).toEqual([
      { dir: "/b", bytes: 4 * GB },
      { dir: "/c", bytes: 4 * GB },
    ]);
  });

  it("--resumable forces the peak even for short videos", async () => {
    await checkDiskPerOutputDir([file("/d", 1, 300)], true);
    expect(calls).toEqual([{ dir: "/d", bytes: 2 * GB }]);
  });
});
