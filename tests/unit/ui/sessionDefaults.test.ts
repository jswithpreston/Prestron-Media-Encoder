import { describe, it, expect } from "vitest";

import {
  memoryForKindChoice,
  sessionDefaults,
  sessionKindNote,
} from "../../../src/ui/sessionDefaults.js";
import { getKindPreset } from "../../../src/cli/kinds.js";

describe("TUI session defaults", () => {
  it("built-in defaults with no memory and no config", () => {
    expect(sessionDefaults(null, {})).toEqual({
      kind: null,
      kindSource: null,
      profile: "auto",
      audio: null,
      crf: null,
      preset: "auto",
      branding: true,
      kindOptions: [],
    });
  });

  it("restores remembered kind options only with a remembered kind", () => {
    expect(sessionDefaults({ kind: "anime", options: ["crf-17"] }, {}).kindOptions).toEqual([
      "crf-17",
    ]);
    expect(sessionDefaults({ options: ["crf-17"] }, {}).kindOptions).toEqual([]);
  });

  it("folder memory beats config defaults", () => {
    const cfg = { defaults: { kind: "movie" as const, branding: false } };
    expect(sessionDefaults(null, cfg)).toMatchObject({
      kind: "movie",
      kindSource: "config",
      branding: false,
    });
    expect(
      sessionDefaults({ kind: "anime", crf: 18, preset: "slow", branding: true }, cfg),
    ).toMatchObject({
      kind: "anime",
      kindSource: "memory",
      crf: 18,
      preset: "slow",
      branding: true,
    });
  });

  it("ignores an unknown remembered preset", () => {
    expect(sessionDefaults({ kind: "anime", preset: "warp" }, {}).preset).toBe("auto");
  });

  it("shows a visible note for remembered and configured kinds only", () => {
    expect(sessionKindNote("anime", "memory", "Anime")).toBe(
      "Using remembered kind anime (Anime) for this folder. Type /kind to change it.",
    );
    expect(sessionKindNote("movie", "config", "Movies")).toContain("config defaults.kind");
    expect(sessionKindNote(null, "memory", "")).toBeNull();
    expect(sessionKindNote("anime", null, "Anime")).toBeNull();
  });

  it("remembers a CRF only when a suggestion changed it", () => {
    const presetCrf = getKindPreset("anime").crf ?? null;
    expect(memoryForKindChoice({ kind: "anime", crf: presetCrf }, {})).toEqual({
      kind: "anime",
      profile: "auto",
      crf: null,
      preset: null,
      options: [],
    });
    expect(memoryForKindChoice({ kind: "anime", crf: 17 }, {}).crf).toBe(17);
    // A CRF that comes from a chosen option is remembered as the option, not as a CRF.
    expect(
      memoryForKindChoice({ kind: "anime", crf: 17, options: ["crf-17", "subs-eng-jpn"] }, {}),
    ).toMatchObject({ crf: null, options: ["crf-17", "subs-eng-jpn"] });
    // A config CRF is the new baseline, so it is not copied into memory either.
    expect(
      memoryForKindChoice({ kind: "anime", crf: 15 }, { kinds: { anime: { crf: 15 } } }).crf,
    ).toBeNull();
  });
});
