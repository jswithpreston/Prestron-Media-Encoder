import { describe, it, expect } from "vitest";
import { mkdtemp, writeFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { prepareOutput } from "../../../../src/core/ffmpeg/prepareOutput.js";

describe("prepareOutput (CORE-M2)", () => {
  it("creates the output dir and removes a stale .part file", async () => {
    const root = await mkdtemp(join(tmpdir(), "prestron-prep-"));
    try {
      const part = join(root, "Prestron-Encoded", "a.mkv.part");
      expect(await prepareOutput({ partFile: part })).toBe(false);
      await writeFile(part, "stale");
      expect(await prepareOutput({ partFile: part })).toBe(true);
      expect(await readdir(join(root, "Prestron-Encoded"))).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("propagates non-ENOENT errors", async () => {
    const fs = {
      mkdir: () => Promise.resolve(undefined),
      unlink: () => Promise.reject(Object.assign(new Error("denied"), { code: "EACCES" })),
    };
    await expect(prepareOutput({ partFile: "/x/y.part" }, fs)).rejects.toThrow("denied");
  });
});
