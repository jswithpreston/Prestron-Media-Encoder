/**
 * Regression: release-style movie file names (found by scripts/validate-kinds.ts).
 * "Movie.Name.2020.mkv" used to become "Movie.Name.2020 [360p] [h264].mkv".
 */
import { describe, it, expect } from "vitest";
import { buildOutputName, cleanFilenameTitle } from "../../../../src/core/naming/index.js";
import type { NamingContext } from "../../../../src/core/naming/index.js";

function movie(path: string, extra: Partial<NamingContext> = {}): NamingContext {
  return {
    mediaInfo: {
      path,
      container: "matroska",
      durationSecs: 6000,
      sizeBytes: 1_000_000,
      bitrateKbps: 5000,
      video: {
        codec: "h264",
        pixFmt: "yuv420p",
        bitDepth: 8,
        width: 640,
        height: 360,
        fps: 24,
        isVfr: false,
        isHdr: false,
        isDolbyVision: false,
      },
      audio: [],
      subtitles: [],
      attachmentCount: 0,
      chapterCount: 0,
      tags: {},
    },
    ...extra,
  };
}

describe("cleanFilenameTitle", () => {
  it.each([
    ["Movie.Name.2020", "Movie Name"],
    ["Movie.Name.2020.1080p.BluRay.x264-GRP", "Movie Name"],
    ["The_Matrix_1999_REMUX", "The Matrix"],
    ["Blade.Runner.2049.2017.2160p", "Blade Runner 2049"],
    ["Some Movie (2019)", "Some Movie"],
    ["Plain Title", "Plain Title"],
    ["1917.2019.1080p", "1917"],
  ])("%s -> %s", (input, expected) => {
    expect(cleanFilenameTitle(input)).toBe(expected);
  });
});

describe("buildOutputName for release-style movies", () => {
  it("cleans the title, extracts the year and names the output codec", () => {
    expect(buildOutputName(movie("/m/Movie.Name.2020.mkv", { outputVideoCodec: "hevc" }))).toBe(
      "Movie Name (2020) [360p] [hevc].mkv",
    );
  });

  it("keeps the source codec when no output codec is given (stream copy)", () => {
    expect(buildOutputName(movie("/m/Movie.Name.2020.1080p.WEB-DL.mkv"))).toBe(
      "Movie Name (2020) [360p] [h264].mkv",
    );
  });

  it("still prefers a title tag over the file name", () => {
    const c = movie("/m/x.2020.mkv", { outputVideoCodec: "hevc" });
    c.mediaInfo.tags = { title: "Real Title", date: "2020-05-01" };
    expect(buildOutputName(c)).toBe("Real Title (2020) [360p] [hevc].mkv");
  });
});
