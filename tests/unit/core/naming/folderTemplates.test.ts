/**
 * Music folder templates: "{album_artist}/{album}/{track:02} - {title}.{ext}" inside
 * Prestron-Encoded, with every segment sanitized and the output kept inside the folder.
 */
import { describe, it, expect } from "vitest";
import { join } from "node:path";
import { buildOutputName, UNKNOWN_DIR } from "../../../../src/core/naming/index.js";
import {
  assertInsideDir,
  buildPlan,
  disambiguateOutputs,
} from "../../../../src/core/policy/planBuilder.js";
import {
  MUSIC_FOLDER_DISC_TEMPLATE,
  MUSIC_FOLDER_TEMPLATE,
} from "../../../../src/core/media/presets.js";
import type { MediaInfo } from "../../../../src/core/probe/index.js";
import type { FfmpegCapabilities } from "../../../../src/core/ffmpeg/capabilities.js";

const caps: FfmpegCapabilities = {
  version: { major: 7, minor: 0, patch: 0, raw: "7.0" },
  hasLibx265: false,
  fpsModeFlag: "-fps_mode",
  fpsModeValue: "passthrough",
};

function track(tags: Record<string, string>, path = "/music/rip/01.flac"): MediaInfo {
  return {
    path,
    container: "flac",
    durationSecs: 200,
    sizeBytes: 30_000_000,
    overallBitrateKbps: 1000,
    bitrateKbps: 1000,
    video: { codec: "none", pixFmt: "none", width: 0, height: 0 },
    audio: [{ index: 0, codec: "flac", channels: 2, isDefault: true, isForced: false }],
    subtitles: [],
    attachments: [],
    attachmentCount: 0,
    chapterCount: 0,
    chapters: [],
    tags,
    nonVideoSizeBytes: 30_000_000,
    mediaClass: "audio",
  } as unknown as MediaInfo;
}

const TAGS = {
  ARTIST: "Some Band",
  ALBUM_ARTIST: "Some Band",
  ALBUM: "Greatest Hits",
  TITLE: "First Song",
  track: "3/12",
  disc: "2/2",
  DATE: "2001",
  GENRE: "Rock",
};

describe("buildOutputName with folder templates", () => {
  it("renders artist/album folders and a padded track number", () => {
    const name = buildOutputName({
      mediaInfo: track(TAGS),
      template: MUSIC_FOLDER_TEMPLATE,
      ext: "opus",
      audio: true,
    });
    expect(name).toBe("Some Band/Greatest Hits/03 - First Song.opus");
  });

  it("disc template and extra tokens", () => {
    expect(
      buildOutputName({
        mediaInfo: track(TAGS),
        template: MUSIC_FOLDER_DISC_TEMPLATE,
        ext: "m4a",
        audio: true,
      }),
    ).toBe("Some Band/Greatest Hits/2-03 - First Song.m4a");
    expect(
      buildOutputName({
        mediaInfo: track(TAGS),
        template: "{genre}/{date} - {album}/{title}.{ext}",
        ext: "mp3",
        audio: true,
      }),
    ).toBe("Rock/2001 - Greatest Hits/First Song.mp3");
  });

  it("album_artist falls back to artist, and artist to album_artist", () => {
    const n = buildOutputName({
      mediaInfo: track({ ARTIST: "Solo", ALBUM: "A", TITLE: "T", track: "1" }),
      template: MUSIC_FOLDER_TEMPLATE,
      ext: "opus",
      audio: true,
    });
    expect(n).toBe("Solo/A/01 - T.opus");
  });

  it("empty folder segments become Unknown and a missing track number is trimmed", () => {
    const n = buildOutputName({
      mediaInfo: track({ TITLE: "Loose" }),
      template: MUSIC_FOLDER_TEMPLATE,
      ext: "opus",
      audio: true,
    });
    expect(n).toBe(`${UNKNOWN_DIR}/${UNKNOWN_DIR}/Loose.opus`);
  });

  it("tag values cannot add folders or climb out", () => {
    const n = buildOutputName({
      mediaInfo: track({
        ALBUM_ARTIST: "../../etc",
        ALBUM: "a/b\\c",
        TITLE: "x/../../y",
        track: "1",
      }),
      template: MUSIC_FOLDER_TEMPLATE,
      ext: "opus",
      audio: true,
    });
    const parts = n.split("/");
    expect(parts).toHaveLength(3);
    for (const p of parts) {
      expect(p).not.toBe("..");
      expect(p).not.toBe(".");
      expect(p.startsWith(".")).toBe(false);
      expect(p).not.toContain("\\");
    }
  });

  it("templates with '..', '.' or a leading '/' stay relative", () => {
    for (const template of ["../{title}.{ext}", "/{title}.{ext}", "./x/../{title}.{ext}"]) {
      const n = buildOutputName({
        mediaInfo: track(TAGS),
        template,
        ext: "opus",
        audio: true,
      });
      expect(n.startsWith("/")).toBe(false);
      expect(n.split("/")).not.toContain("..");
      expect(() => {
        assertInsideDir("/out", join("/out", n));
      }).not.toThrow();
    }
  });

  it("Windows reserved names are neutralised per segment", () => {
    const n = buildOutputName({
      mediaInfo: track({ ALBUM_ARTIST: "CON", ALBUM: "nul", TITLE: "t", track: "1" }),
      template: MUSIC_FOLDER_TEMPLATE,
      ext: "opus",
      audio: true,
    });
    expect(n).toBe("_CON/_nul/01 - t.opus");
  });
});

describe("buildPlan with a music folder template", () => {
  it("places the output under Prestron-Encoded/<artist>/<album>/", () => {
    const plan = buildPlan(track(TAGS), { kind: "unknown", confidence: 0, reasons: [] }, caps, {
      kind: "music",
      namingTemplate: MUSIC_FOLDER_TEMPLATE,
    });
    expect(plan.outputFile).toBe(
      "/music/rip/Prestron-Encoded/Some Band/Greatest Hits/03 - First Song.opus",
    );
    expect(plan.partFile).toBe(`${plan.outputFile}.part`);
    expect(plan.estimatedOutputDir).toBe("/music/rip/Prestron-Encoded");
  });

  it("collisions in the same album folder get a hash suffix, in the same folder", () => {
    const opts = { kind: "music" as const, namingTemplate: MUSIC_FOLDER_TEMPLATE };
    const cls = { kind: "unknown" as const, confidence: 0, reasons: [] };
    const a = buildPlan(track(TAGS, "/music/rip/01.flac"), cls, caps, opts);
    const b = buildPlan(track(TAGS, "/music/rip/01 (copy).flac"), cls, caps, opts);
    const [x, y] = disambiguateOutputs([a, b]);
    expect(x?.outputFile).not.toBe(y?.outputFile);
    for (const p of [x, y]) {
      expect(p?.outputFile.startsWith("/music/rip/Prestron-Encoded/Some Band/Greatest Hits/")).toBe(
        true,
      );
      expect(p?.outputFile).toMatch(/03 - First Song \[[0-9a-f]{6}\]\.opus$/);
    }
  });
});
