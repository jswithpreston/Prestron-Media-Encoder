/** CORE-M6 / CORE-M8: scanner and episode parser fixes. */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { join, basename } from "node:path";
import { tmpdir } from "node:os";
import { scanDirectory } from "../../../../src/core/scanner/index.js";
import {
  parseEpisode,
  hasNxNN,
  hasResolutionToken,
} from "../../../../src/core/scanner/episodeParser.js";

describe("episode parser — resolution false positives (CORE-M6)", () => {
  it.each([
    "Movie.1920x1080",
    "Movie.1280x720.BluRay",
    "Cool Film 3840x2160",
    "Some Movie - 1920x1080 - HEVC",
  ])("does not parse '%s' as an episode", (stem) => {
    expect(parseEpisode(stem)).toBeNull();
    expect(hasNxNN(stem)).toBe(false);
  });

  it("still parses genuine NxNN markers", () => {
    const ep = parseEpisode("Show Name - 1x05 - Title");
    expect(ep).toMatchObject({ show: "Show Name", season: 1, episode: 5, episodeTitle: "Title" });
    expect(parseEpisode("Show.2x105")).toMatchObject({ season: 2, episode: 105 });
  });

  it("requires word boundaries around NxNN", () => {
    expect(hasNxNN("abc1x05")).toBe(false);
    expect(hasNxNN("1x05")).toBe(true);
  });

  it("detects known resolution tokens only", () => {
    expect(hasResolutionToken("a.1920x1080.b")).toBe(true);
    expect(hasResolutionToken("a.1x05.b")).toBe(false);
  });

  it("maps a Specials folder to season 0", () => {
    expect(parseEpisode("[Grp] Show - 03 [1080p]", "Specials")).toMatchObject({ season: 0 });
  });
});

describe("scanner — extensions, AppleDouble, specials, sort, skipped (CORE-M8)", () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "prestron-scan-extra-"));
    for (const f of [
      "a.m2ts",
      "b.mpg",
      "c.mpeg",
      "d.flv",
      "e.vob",
      "f.ogm",
      "g.3gp",
      "._AppleDouble.mkv",
      "notes.txt",
      "Show.S01E10.mkv",
      "Show.S01E2.mkv",
    ]) {
      await writeFile(join(dir, f), "x");
    }
    await mkdir(join(dir, "Season 00"));
    await writeFile(join(dir, "Season 00", "Show.S00E01.mkv"), "x");
    await mkdir(join(dir, "Specials"));
    await writeFile(join(dir, "Specials", "Show.Special.S00E02.mkv"), "x");
    await mkdir(join(dir, "Extras"));
    await writeFile(join(dir, "Extras", "bonus.mkv"), "x");
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("scans the extended extensions, skips AppleDouble, keeps Specials, ignores Extras", async () => {
    const r = await scanDirectory(dir);
    const names = r.files.map((f) => basename(f.path));
    for (const n of ["a.m2ts", "b.mpg", "c.mpeg", "d.flv", "e.vob", "f.ogm", "g.3gp"]) {
      expect(names).toContain(n);
    }
    expect(names).not.toContain("._AppleDouble.mkv");
    expect(names).toContain("Show.S00E01.mkv");
    expect(names).toContain("Show.Special.S00E02.mkv");
    expect(names).not.toContain("bonus.mkv");
  });

  it("reports skipped counts", async () => {
    const r = await scanDirectory(dir);
    expect(r.skipped?.appleDouble).toBe(1);
    expect(r.skipped?.nonVideoFiles).toBe(1);
    expect(r.skipped?.ignoredDirs).toBe(1);
    expect(r.skipped?.ignoredDirNames).toEqual(["Extras"]);
  });

  it("sorts numerically (E2 before E10)", async () => {
    const r = await scanDirectory(dir);
    const names = r.files.map((f) => basename(f.path));
    expect(names.indexOf("Show.S01E2.mkv")).toBeLessThan(names.indexOf("Show.S01E10.mkv"));
  });
});
