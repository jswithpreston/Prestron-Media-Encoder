/**
 * Kind options end to end in the CLI layer: flags -> NormalizedOptions -> layers
 * (batch, folder memory) -> plan -> ffmpeg args, plus `prestron kinds`.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";

import {
  DEFAULT_OPTIONS,
  normalizeOptions,
  parseStoredOptions,
  serializeOptions,
  validateFlags,
} from "../../../src/cli/batchOptions.js";
import { setActiveConfig } from "../../../src/cli/config.js";
import {
  applyKindToOptions,
  kindOptionEffect,
  kindOptionsError,
  listKindPresets,
} from "../../../src/cli/kinds.js";
import { rememberableFromFlags, resolveLayeredOptions } from "../../../src/cli/optionLayers.js";
import { loadFolderMemory, saveFolderMemory } from "../../../src/cli/folderMemory.js";
import { addPlanningOptions, explicitFlags, resolveFlowOptions } from "../../../src/cli/encode.js";
import { buildFilePlan, segmentable } from "../../../src/cli/batchRunner.js";
import { buildMuxArgs } from "../../../src/core/segments/args.js";
import { formatKinds, listKinds, makeKindsCommand } from "../../../src/cli/kindsCommand.js";
import { buildArgs } from "../../../src/core/ffmpeg/argBuilder.js";
import { createSqliteJournalStore } from "../../../src/core/jobs/sqliteJournalStore.js";
import { buildProgram } from "../../../src/bin/program.js";
import { ExitError } from "../../../src/cli/errors.js";
import type { MediaKind } from "../../../src/core/media/kind.js";
import type { MediaInfo } from "../../../src/core/probe/index.js";
import type { FfmpegCapabilities } from "../../../src/core/ffmpeg/capabilities.js";
import type { NormalizedOptions } from "../../../src/cli/batchOptions.js";
import { animeInfo } from "../../helpers/mediaFixtures.js";

afterEach(() => {
  setActiveConfig(null);
});

const caps: FfmpegCapabilities = {
  version: { major: 7, minor: 0, patch: 0, raw: "7.0" },
  hasLibx265: true,
  fpsModeFlag: "-fps_mode",
  fpsModeValue: "passthrough",
};

describe("NormalizedOptions.options", () => {
  it("defaults to [] and round-trips through the batch JSON", () => {
    expect(DEFAULT_OPTIONS.options).toEqual([]);
    const o = normalizeOptions({ kind: "anime", option: ["crf-17", "8bit", "crf-17"] });
    expect(o.options).toEqual(["crf-17", "8bit"]);
    expect(parseStoredOptions(serializeOptions(o))?.options).toEqual(["crf-17", "8bit"]);
  });

  it("legacy / malformed stored options parse to []", () => {
    expect(parseStoredOptions(JSON.stringify({ kind: "anime" }))?.options).toEqual([]);
    expect(
      parseStoredOptions(JSON.stringify({ kind: "anime", options: ["ok", 3, "BAD ID"] }))?.options,
    ).toEqual(["ok"]);
  });

  it("switching kind without --option clears the options; same kind keeps them", () => {
    const base = normalizeOptions({ kind: "anime", option: ["crf-17"] });
    expect(normalizeOptions({ kind: "movie" }, base).options).toEqual([]);
    expect(normalizeOptions({ kind: "anime" }, base).options).toEqual(["crf-17"]);
    expect(normalizeOptions({ crf: "20" }, base).options).toEqual(["crf-17"]);
  });

  it("validateFlags rejects malformed ids", () => {
    expect(() => {
      validateFlags({ option: ["Bad Id"] });
    }).toThrow(ExitError);
    expect(() => {
      validateFlags({ option: ["crf-18"] });
    }).not.toThrow();
  });
});

describe("option layering", () => {
  it("--option needs a kind and valid ids", () => {
    expect(() => resolveLayeredOptions({ cli: { option: ["crf-18"] }, config: {} })).toThrow(
      /needs a media kind/,
    );
    expect(() =>
      resolveLayeredOptions({ cli: { kind: "music", option: ["crf-18"] }, config: {} }),
    ).toThrow(/unknown option for kind music: crf-18/);
    expect(kindOptionsError("music", ["audio-flac"])).toBeNull();
  });

  it("restores remembered options for the remembered kind", () => {
    const r = resolveLayeredOptions({
      cli: {},
      memory: { kind: "anime", options: ["subs-eng-jpn", "crf-17"] },
      config: {},
    });
    expect(r.options.options).toEqual(["crf-17", "subs-eng-jpn"]); // preset order
  });

  it("a remembered kind without options does not inherit another kind's ids", () => {
    const stored = normalizeOptions({ kind: "movie", option: ["crf-22"] });
    const r = resolveLayeredOptions({ cli: {}, stored, memory: { kind: "anime" }, config: {} });
    expect(r.options.kind).toBe("anime");
    expect(r.options.options).toEqual([]);
  });

  it("stale remembered ids are dropped quietly", () => {
    const r = resolveLayeredOptions({
      cli: {},
      memory: { kind: "anime", options: ["gone-option", "8bit"] },
      config: {},
    });
    expect(r.options.options).toEqual(["8bit"]);
  });

  it("rememberableFromFlags includes typed options", () => {
    expect(rememberableFromFlags({ kind: "anime", option: ["8bit"] })).toMatchObject({
      kind: "anime",
      options: ["8bit"],
    });
    expect(rememberableFromFlags({ kind: "anime" }).options).toBeUndefined();
  });

  it("resume reuses the options stored with the active batch", () => {
    const store = createSqliteJournalStore(":memory:");
    store.createBatch({
      rootPath: "/media",
      createdAt: 1,
      status: "active",
      optionsJson: serializeOptions(normalizeOptions({ kind: "anime", option: ["crf-17"] })),
    });
    const o = resolveFlowOptions(store, "/media", {}, vi.fn(), { memory: null });
    expect(o).toMatchObject({ kind: "anime", options: ["crf-17"] });
    store.close();
  });
});

describe("folder memory keeps options", () => {
  let dir = "";
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "prestron-kopt-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  it("saves and reloads option ids", () => {
    const mem = join(dir, "folders.json");
    expect(saveFolderMemory(dir, { kind: "music", options: ["audio-flac", "folders"] }, mem)).toBe(
      true,
    );
    expect(loadFolderMemory(dir, mem)).toMatchObject({
      kind: "music",
      options: ["audio-flac", "folders"],
    });
  });
});

describe("applyKindToOptions precedence with options", () => {
  it("explicit flag > option > config [kinds] > preset", () => {
    const cfg = { kinds: { anime: { crf: 19 } } };
    const withOpt = normalizeOptions({ kind: "anime", option: ["crf-17", "preset-medium"] });
    expect(applyKindToOptions(withOpt, cfg)).toMatchObject({ crf: 17, preset: "medium" });
    expect(applyKindToOptions({ ...withOpt, crf: 25 }, cfg).crf).toBe(25);
    expect(applyKindToOptions(normalizeOptions({ kind: "anime" }), cfg).crf).toBe(19);
  });
  it("audio and naming come from options when not set explicitly", () => {
    const o = normalizeOptions({ kind: "music", option: ["audio-flac", "folders"] });
    const eff = applyKindToOptions(o, {});
    expect(eff.audio).toBe("flac");
    expect(eff.namingTemplate).toContain("{album}/");
    expect(applyKindToOptions({ ...o, audio: "mp3" }, {}).audio).toBe("mp3");
  });
  it("kindOptionEffect is empty without a kind", () => {
    expect(kindOptionEffect({ kind: null, options: ["8bit"] })).toEqual({});
  });
});

// ---------------------------------------------------------------------------
// Exit criterion: every option shown in the picker changes the plan when toggled
// ---------------------------------------------------------------------------

function jpnFirstInfo(): MediaInfo {
  const info = animeInfo();
  const [eng, jpn, comm] = info.audio;
  if (!eng || !jpn || !comm) throw new Error("fixture");
  info.audio = [{ ...jpn, isDefault: true }, { ...eng, isDefault: false }, comm];
  return info;
}

function musicInfo(): MediaInfo {
  return {
    ...animeInfo(),
    path: "/music/rip/01.flac",
    container: "flac",
    durationSecs: 200,
    mediaClass: "audio",
    video: { ...animeInfo().video, codec: "none", pixFmt: "none", width: 0, height: 0 },
    audio: [{ index: 0, codec: "flac", channels: 2, isDefault: true, isForced: false }],
    subtitles: [],
    coverArt: [{ index: 1, codec: "mjpeg", attachedPic: true }],
    tags: { ARTIST: "Band", ALBUM: "Album", TITLE: "Song", track: "1" },
  } as unknown as MediaInfo;
}

function fingerprint(info: MediaInfo, opts: NormalizedOptions): string {
  const plan = buildFilePlan(
    { path: info.path, parentDir: "/media/anime", episode: null },
    info,
    caps,
    opts,
    true,
  );
  const { reasons: _r, warnings: _w, ...rest } = plan;
  return JSON.stringify({ rest, args: buildArgs(plan, caps) });
}

describe("every kind option changes the plan or the ffmpeg args", () => {
  const fixtures = (kind: MediaKind): MediaInfo[] =>
    kind === "music" ? [musicInfo()] : [animeInfo(), jpnFirstInfo()];
  // Cover art is already dropped for Opus, so no-cover is checked on top of a FLAC choice.
  const bases = (kind: MediaKind): string[][] => (kind === "music" ? [[], ["audio-flac"]] : [[]]);

  for (const preset of listKindPresets()) {
    for (const opt of preset.options) {
      it(`${preset.kind}: --option ${opt.id}`, () => {
        let changed = false;
        for (const info of fixtures(preset.kind)) {
          for (const base of bases(preset.kind)) {
            if (base.includes(opt.id)) continue;
            const a = normalizeOptions({ kind: preset.kind, option: base });
            const b = normalizeOptions({ kind: preset.kind, option: [...base, opt.id] });
            if (fingerprint(info, a) !== fingerprint(info, b)) changed = true;
          }
        }
        expect(changed).toBe(true);
      });
    }
  }

  it("audio-selecting plans stay segmentable; the mux maps the selected tracks", () => {
    const info = animeInfo();
    const opts = normalizeOptions({ kind: "anime", option: ["audio-jpn-first"] });
    const plan = buildFilePlan(
      { path: info.path, parentDir: "/media/anime", episode: null },
      info,
      caps,
      opts,
    );
    expect(plan.audioStreams).toBeDefined();
    expect(segmentable(plan, info, true)).toBe(true);
    const mux = buildMuxArgs(plan, "/tmp/list.txt", 0);
    const maps = mux.flatMap((a, i) => (a === "-map" ? [mux[i + 1]] : []));
    const audioMaps = maps.filter((m) => m !== undefined && /^1:\d+$/.test(m));
    expect(audioMaps.slice(0, plan.audioStreams?.length)).toEqual(
      (plan.audioStreams ?? []).map((a) => `1:${String(a.sourceIndex)}`),
    );
    expect(mux).not.toContain("1:a?");
    expect(mux.join(" ")).toMatch(/-disposition:a:0 default/);
    const plain = buildFilePlan(
      { path: info.path, parentDir: "/media/anime", episode: null },
      info,
      caps,
      normalizeOptions({ kind: "anime", option: ["subs-eng-jpn"] }),
    );
    expect(segmentable(plain, info, true)).toBe(true);
  });
});

describe("--option flag and prestron kinds", () => {
  it("--option is repeatable and counted as an explicit flag", () => {
    const cmd = addPlanningOptions(new Command("x").exitOverride());
    cmd.parse(["--kind", "anime", "--option", "crf-17", "--option", "8bit"], { from: "user" });
    expect(explicitFlags(cmd)).toMatchObject({ kind: "anime", option: ["crf-17", "8bit"] });
  });

  it("encode and resume both accept --option; kinds is registered", () => {
    const program = buildProgram("0.0.0");
    for (const name of ["encode", "resume"]) {
      const c = program.commands.find((x) => x.name() === name);
      expect(c?.options.some((o) => o.long === "--option")).toBe(true);
    }
    expect(program.commands.some((x) => x.name() === "kinds")).toBe(true);
  });

  it("lists every kind with its option ids", () => {
    const kinds = listKinds();
    expect(kinds.map((k) => k.kind)).toEqual(listKindPresets().map((p) => p.kind));
    const anime = kinds.find((k) => k.kind === "anime");
    expect(anime?.options.map((o) => o.id)).toContain("subs-eng-jpn");
    expect(anime?.options.find((o) => o.id === "crf-17")).toMatchObject({
      group: "crf",
      apply: { crf: 17 },
    });
    const text = formatKinds(kinds);
    expect(text).toContain("music (Music): audio only");
    expect(text).toContain("--option folders");
  });

  it("kinds --json prints parseable JSON", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await makeKindsCommand().parseAsync(["--json"], { from: "user" });
    const out = JSON.parse(String(log.mock.calls[0]?.[0])) as { kind: string }[];
    expect(out.length).toBe(listKindPresets().length);
    log.mockRestore();
  });
});
