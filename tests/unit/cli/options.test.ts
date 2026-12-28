import { describe, it, expect, vi } from "vitest";
import {
  normalizeOptions,
  parseStoredOptions,
  validateFlags,
  serializeOptions,
  DEFAULT_OPTIONS,
} from "../../../src/cli/batchOptions.js";
import { resolveBinaries } from "../../../src/cli/binaries.js";
import { ExitError } from "../../../src/cli/errors.js";
import { createSqliteJournalStore } from "../../../src/core/jobs/sqliteJournalStore.js";
import { resolveFlowOptions } from "../../../src/cli/encode.js";

describe("resolveBinaries precedence", () => {
  it("flag > env > default", () => {
    const env = { PRESTRON_FFMPEG: "/env/ffmpeg", PRESTRON_FFPROBE: "/env/ffprobe" };
    expect(resolveBinaries({ ffmpegPath: "/flag/ffmpeg" }, env).ffmpegPath).toBe("/flag/ffmpeg");
    expect(resolveBinaries({}, env).ffmpegPath).toBe("/env/ffmpeg");
    expect(resolveBinaries({}, env).ffprobePath).toBe("/env/ffprobe");
    expect(resolveBinaries({}, {})).toEqual({ ffmpegPath: "ffmpeg", ffprobePath: "ffprobe" });
  });
});

describe("batch options", () => {
  it("validates crf / preset / profile with usage errors", () => {
    expect(() => validateFlags({ crf: "99" })).toThrow(ExitError);
    expect(() => validateFlags({ preset: "warp" })).toThrow(ExitError);
    expect(() => validateFlags({ profile: "bogus" })).toThrow(ExitError);
    expect(() => validateFlags({ crf: "18", preset: "slow", profile: "anime" })).not.toThrow();
  });

  it("round-trips through the stored JSON", () => {
    const o = normalizeOptions({ profile: "anime", crf: "20", preset: "slow", force: true });
    expect(parseStoredOptions(serializeOptions(o))).toEqual(o);
  });

  it("reads legacy CLI and TUI option shapes", () => {
    const cli = parseStoredOptions(
      JSON.stringify({ yes: true, profile: "movie", crf: "19", ffmpegPath: "ffmpeg" }),
    );
    expect(cli).toMatchObject({ profile: "movie", crf: 19 });
    const tui = parseStoredOptions(
      JSON.stringify({
        profile: "series",
        crfOverride: 24,
        presetOverride: "fast",
        brandingEnabled: false,
      }),
    );
    expect(tui).toMatchObject({ profile: "series", crf: 24, preset: "fast", branding: false });
    expect(parseStoredOptions("not json")).toBeNull();
    expect(parseStoredOptions(undefined)).toBeNull();
  });

  it("explicit flags override stored defaults; absent flags keep them", () => {
    const stored = normalizeOptions({ profile: "anime", crf: "20" });
    const merged = normalizeOptions({ preset: "slow" }, stored);
    expect(merged.profile).toBe("anime");
    expect(merged.crf).toBe(20);
    expect(merged.preset).toBe("slow");
  });
});

describe("resume loads stored batch options", () => {
  it("uses the active batch options as defaults and warns on a profile override", () => {
    const store = createSqliteJournalStore(":memory:");
    store.createBatch({
      rootPath: "/media",
      createdAt: 1,
      status: "active",
      optionsJson: serializeOptions(normalizeOptions({ profile: "anime", crf: "20" })),
    });
    const warn = vi.fn();
    const same = resolveFlowOptions(store, "/media", {}, warn);
    expect(same).toMatchObject({ profile: "anime", crf: 20 });
    expect(warn).not.toHaveBeenCalled();

    const over = resolveFlowOptions(store, "/media", { profile: "movie" }, warn);
    expect(over.profile).toBe("movie");
    expect(over.crf).toBe(20);
    expect(warn).toHaveBeenCalledOnce();
    expect(String(warn.mock.calls[0]?.[0])).toContain("anime");

    // no batch for another folder: plain defaults
    expect(resolveFlowOptions(store, "/other", {}, warn)).toEqual(DEFAULT_OPTIONS);
    store.close();
  });
});
