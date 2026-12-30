/**
 * Unit tests: naming module — sanitizeFilename + buildOutputName
 */

import { describe, it, expect } from "vitest";
import { sanitizeFilename, buildOutputName } from "../../../../src/core/naming/index.js";
import type { NamingContext } from "../../../../src/core/naming/index.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const baseVideo = {
  codec: "h264",
  pixFmt: "yuv420p",
  bitDepth: 8 as const,
  width: 1280,
  height: 720,
  fps: 23.976,
  isVfr: false,
  isHdr: false,
  isDolbyVision: false,
};

function ctx(overrides: Partial<NamingContext> = {}): NamingContext {
  return {
    mediaInfo: {
      path: "/media/show/episode.mkv",
      container: "matroska",
      durationSecs: 1440,
      sizeBytes: 100_000,
      bitrateKbps: 500,
      video: baseVideo,
      audio: [],
      subtitles: [],
      attachmentCount: 0,
      chapterCount: 0,
      tags: {},
    },
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// sanitizeFilename
// ---------------------------------------------------------------------------

describe("sanitizeFilename", () => {
  it("strips forward slashes", () => {
    expect(sanitizeFilename("a/b/c")).not.toContain("/");
  });

  it("strips backslashes", () => {
    expect(sanitizeFilename("a\\b")).not.toContain("\\");
  });

  it("strips colon", () => {
    expect(sanitizeFilename("Movie: The Sequel")).not.toContain(":");
  });

  it('strips Windows-invalid chars *?"<>|', () => {
    const result = sanitizeFilename('a*b?c"d<e>f|g');
    expect(result).not.toMatch(/[*?"<>|]/);
  });

  it("collapses multiple spaces", () => {
    expect(sanitizeFilename("a  b   c")).toBe("a b c");
  });

  it("trims leading/trailing whitespace and dashes", () => {
    expect(sanitizeFilename("  - hello - ")).toBe("hello");
  });

  it("handles unicode safely", () => {
    const s = sanitizeFilename("日本語タイトル");
    expect(s).toBe("日本語タイトル");
  });

  it("enforces 200-byte limit without breaking multibyte chars", () => {
    // Each "あ" is 3 bytes in UTF-8; 68 × 3 = 204 bytes > 200
    const longName = "あ".repeat(68);
    const result = sanitizeFilename(longName);
    expect(Buffer.byteLength(result, "utf8")).toBeLessThanOrEqual(200);
    // Must not end with a partial/replacement char
    expect(result).not.toContain("\uFFFD");
  });

  it("returns empty string for all-unsafe input", () => {
    const result = sanitizeFilename("/:*?");
    // Result should be safe (just dashes or empty after trim)
    expect(result).not.toMatch(/[/:*?]/);
  });
});

// ---------------------------------------------------------------------------
// buildOutputName — series template
// ---------------------------------------------------------------------------

describe("buildOutputName — series", () => {
  it("produces series template when episode is present", () => {
    const episode = { show: "Silicon Valley", season: 1, episode: 3, isSpecial: false, raw: "" };
    const name = buildOutputName(ctx({ episode }));
    expect(name).toMatch(/S01E03/);
    expect(name).toMatch(/720p/);
    expect(name).toMatch(/\.mkv$/);
  });

  it("zero-pads season and episode", () => {
    const episode = { show: "Show", season: 2, episode: 9, isSpecial: false, raw: "" };
    const name = buildOutputName(ctx({ episode }));
    expect(name).toMatch(/S02E09/);
  });

  it("uses show name from parsedEpisode", () => {
    const episode = { show: "My Show", season: 1, episode: 1, isSpecial: false, raw: "" };
    const name = buildOutputName(ctx({ episode }));
    expect(name).toMatch(/My Show/);
  });
});

// ---------------------------------------------------------------------------
// buildOutputName — movie template
// ---------------------------------------------------------------------------

describe("buildOutputName — movie", () => {
  it("produces movie template when no episode is present", () => {
    const name = buildOutputName(
      ctx({
        mediaInfo: {
          path: "/media/Movie (2021).mkv",
          container: "matroska",
          durationSecs: 7200,
          sizeBytes: 5_000_000,
          bitrateKbps: 5000,
          video: baseVideo,
          audio: [],
          subtitles: [],
          attachmentCount: 0,
          chapterCount: 0,
          tags: { date: "2021" },
        },
        episode: null,
      }),
    );
    expect(name).toMatch(/720p/);
    expect(name).toMatch(/\.mkv$/);
  });

  it("falls back to filename stem when title is empty", () => {
    const name = buildOutputName(
      ctx({
        mediaInfo: {
          path: "/media/My.Great.Movie.mkv",
          container: "matroska",
          durationSecs: 7200,
          sizeBytes: 5_000_000,
          bitrateKbps: 5000,
          video: baseVideo,
          audio: [],
          subtitles: [],
          attachmentCount: 0,
          chapterCount: 0,
          tags: {},
        },
        episode: null,
      }),
    );
    // Should include something from the filename or be non-empty
    expect(name.length).toBeGreaterThan(0);
    expect(name).toMatch(/\.mkv$/);
  });
});

// ---------------------------------------------------------------------------
// CORE-H4 / SEC-M1 / SEC-M2 / CORE-L4 / CORE-L5
// ---------------------------------------------------------------------------

import { appendToStem, sanitizeStem, truncateUtf8 } from "../../../../src/core/naming/index.js";

describe("buildOutputName — long names keep the extension (CORE-H4, SEC-M1)", () => {
  it("truncates the stem, never the .mkv extension", () => {
    const name = buildOutputName(
      ctx({ mediaInfo: { ...ctx().mediaInfo, tags: { title: "A".repeat(400) } } }),
    );
    expect(name.endsWith(".mkv")).toBe(true);
    expect(Buffer.byteLength(name, "utf8")).toBeLessThanOrEqual(200);
  });

  it("truncates multi-byte titles on a code point boundary", () => {
    const name = buildOutputName(
      ctx({ mediaInfo: { ...ctx().mediaInfo, tags: { title: "日本語".repeat(80) } } }),
    );
    expect(name.endsWith(".mkv")).toBe(true);
    expect(name).not.toContain("\ufffd");
    expect(Buffer.byteLength(name, "utf8")).toBeLessThanOrEqual(200);
  });

  it("appends .mkv even when a custom template has no extension", () => {
    expect(buildOutputName(ctx({ template: "{title}" }))).toMatch(/\.mkv$/);
  });

  it("does not double the extension when the template already has it", () => {
    expect(buildOutputName(ctx({ template: "{title}.{ext}" }))).not.toMatch(/\.mkv\.mkv$/);
  });

  it("sanitizeFilename keeps a short extension when truncating", () => {
    const r = sanitizeFilename(`${"x".repeat(300)}.mkv`);
    expect(r.endsWith(".mkv")).toBe(true);
    expect(Buffer.byteLength(r)).toBeLessThanOrEqual(200);
  });
});

/* eslint-disable no-control-regex */
describe("sanitization hardening (SEC-M2)", () => {
  it("strips NUL and control characters", () => {
    expect(sanitizeStem("a\u0000b\u001fc\u007fd")).not.toMatch(/[\u0000-\u001f\u007f]/);
    const name = buildOutputName(
      ctx({ mediaInfo: { ...ctx().mediaInfo, tags: { title: "Ti\u0000tle\n" } } }),
    );
    expect(name).not.toMatch(/[\u0000-\u001f]/);
  });

  it("prefixes Windows reserved device names", () => {
    expect(sanitizeStem("CON")).toBe("_CON");
    expect(sanitizeStem("lpt1")).toBe("_lpt1");
    expect(
      buildOutputName(
        ctx({ template: "{title}", mediaInfo: { ...ctx().mediaInfo, tags: { title: "NUL" } } }),
      ),
    ).toBe("_NUL.mkv");
  });

  it("removes trailing dots/spaces and leading dots", () => {
    expect(sanitizeStem("Movie... ")).toBe("Movie");
    expect(sanitizeStem(".hidden")).toBe("hidden");
  });

  it("falls back to the source stem for empty / '.' / '..' titles", () => {
    for (const title of ["", ".", "..", "///", "   "]) {
      const name = buildOutputName(
        ctx({ template: "{title}", mediaInfo: { ...ctx().mediaInfo, tags: { title } } }),
      );
      expect(name).toBe("episode.mkv");
    }
  });

  it("never yields path separators", () => {
    const name = buildOutputName(
      ctx({ mediaInfo: { ...ctx().mediaInfo, tags: { title: "../../x" } } }),
    );
    expect(name).not.toMatch(/[/\\]/);
    expect(name.startsWith(".")).toBe(false);
  });
});

describe("helpers", () => {
  it("truncateUtf8 never splits a code point", () => {
    expect(truncateUtf8("日本語", 4)).toBe("日");
    expect(truncateUtf8("abc", 10)).toBe("abc");
  });

  it("appendToStem inserts before the extension within the byte limit", () => {
    expect(appendToStem("a.mkv", " [abc123]")).toBe("a [abc123].mkv");
    const long = appendToStem(`${"x".repeat(250)}.mkv`, " [abc123]");
    expect(long.endsWith(" [abc123].mkv")).toBe(true);
    expect(Buffer.byteLength(long)).toBeLessThanOrEqual(200);
  });
});

describe("year fallback from filename (CORE-L5)", () => {
  it("uses (2019) from the source filename when no tag is present", () => {
    const name = buildOutputName(
      ctx({ mediaInfo: { ...ctx().mediaInfo, path: "/m/Cool Movie (2019).mkv" } }),
    );
    expect(name).toContain("(2019)");
  });
});
