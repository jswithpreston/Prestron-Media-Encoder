import { describe, it, expect, vi } from "vitest";
import {
  normalizeOptions,
  parseStoredOptions,
  validateFlags,
  serializeOptions,
  DEFAULT_OPTIONS,
} from "../../../src/cli/batchOptions.js";
import { applyKindToOptions, getKindPreset } from "../../../src/cli/kinds.js";
import { persistBatchOptions } from "../../../src/cli/batchRunner.js";
import type { JournalStore } from "../../../src/core/jobs/journalStore.js";
import { resolveBinaries } from "../../../src/cli/binaries.js";
import { ExitError } from "../../../src/cli/errors.js";
import { createSqliteJournalStore } from "../../../src/core/jobs/sqliteJournalStore.js";
import { explicitFlags, makeEncodeCommand, resolveFlowOptions } from "../../../src/cli/encode.js";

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

describe("--kind", () => {
  it("validates and normalizes the kind flag", () => {
    expect(() => validateFlags({ kind: "bogus" })).toThrow(ExitError);
    expect(() => validateFlags({ kind: "musicVideo" })).not.toThrow();
    expect(normalizeOptions({ kind: "anime" }).kind).toBe("anime");
    expect(DEFAULT_OPTIONS.kind).toBeNull();
  });

  it("round-trips through stored JSON and ignores invalid stored kinds", () => {
    const o = normalizeOptions({ kind: "music" });
    expect(parseStoredOptions(serializeOptions(o))?.kind).toBe("music");
    expect(parseStoredOptions(JSON.stringify({ kind: "nope" }))?.kind).toBeNull();
  });

  it("applyKindToOptions fills unset values and keeps explicit ones", () => {
    const filled = applyKindToOptions(normalizeOptions({ kind: "anime" }));
    expect(filled.profile).toBe("anime");
    expect(filled.crf).toBe(getKindPreset("anime").crf ?? null);
    const explicit = applyKindToOptions(normalizeOptions({ kind: "anime", crf: "30" }));
    expect(explicit.crf).toBe(30);
    expect(applyKindToOptions(DEFAULT_OPTIONS)).toBe(DEFAULT_OPTIONS);
  });

  it("resume reuses the stored kind and refuses switching on an active batch", () => {
    const store = createSqliteJournalStore(":memory:");
    store.createBatch({
      rootPath: "/media",
      createdAt: 1,
      status: "active",
      optionsJson: serializeOptions(normalizeOptions({ kind: "series" })),
    });
    const warn = vi.fn();
    expect(resolveFlowOptions(store, "/media", {}, warn).kind).toBe("series");
    expect(resolveFlowOptions(store, "/media", { kind: "series" }, warn).kind).toBe("series");
    expect(() => resolveFlowOptions(store, "/media", { kind: "movie" }, warn)).toThrow(ExitError);
    store.close();
  });

  it("persistBatchOptions writes back only when the store supports it", () => {
    const store = createSqliteJournalStore(":memory:");
    const batch = store.createBatch({
      rootPath: "/m",
      createdAt: 1,
      status: "active",
      optionsJson: serializeOptions(DEFAULT_OPTIONS),
    });
    const next = normalizeOptions({ kind: "movie" });
    const supported =
      typeof (store as { updateBatchOptions?: unknown }).updateBatchOptions === "function";
    expect(persistBatchOptions(store, batch, next)).toBe(supported);
    expect(persistBatchOptions(store, batch, DEFAULT_OPTIONS)).toBe(true);
    const upd = vi.fn(() => true);
    const fake = { updateBatchOptions: upd } as unknown as JournalStore;
    expect(persistBatchOptions(fake, batch, next)).toBe(true);
    expect(upd).toHaveBeenCalledWith(batch.id, serializeOptions(next));
    store.close();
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

describe("--resumable / --no-resumable", () => {
  const parse = (argv: string[]) => {
    const cmd = makeEncodeCommand();
    cmd.exitOverride();
    cmd.action(() => undefined);
    cmd.parse(["node", "encode", ...argv]);
    return explicitFlags(cmd);
  };

  it("is absent unless typed, and stored on the batch when given", () => {
    expect(parse(["/x"]).resumable).toBeUndefined();
    expect(parse(["/x", "--resumable"]).resumable).toBe(true);
    expect(parse(["/x", "--no-resumable"]).resumable).toBe(false);

    const store = createSqliteJournalStore(":memory:");
    store.createBatch({
      rootPath: "/media",
      createdAt: 1,
      status: "active",
      optionsJson: serializeOptions(normalizeOptions({ resumable: false })),
    });
    // resume without the flag keeps the stored choice; the flag overrides it
    expect(resolveFlowOptions(store, "/media", {}, vi.fn()).resumable).toBe(false);
    expect(resolveFlowOptions(store, "/media", { resumable: true }, vi.fn()).resumable).toBe(true);
    store.close();
  });
});
