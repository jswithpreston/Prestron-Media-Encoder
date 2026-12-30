import { describe, it, expect, vi } from "vitest";
import React from "react";
import { render } from "ink-testing-library";
import {
  KindPanel,
  initialKindPanelState,
  reduceKindKey,
  resolveKindChoice,
  toggleKindOption,
} from "../../../src/ui/components/KindPanel.js";
import { MEDIA_KINDS } from "../../../src/core/media/kind.js";
import { getKindPreset, type KindCandidate } from "../../../src/cli/kinds.js";

const candidates: KindCandidate[] = [
  { kind: "movie", score: 0.9, reason: "feature-length, single file" },
  ...MEDIA_KINDS.filter((k) => k !== "movie").map((kind) => ({
    kind,
    score: 0.1,
    reason: "weak",
  })),
];

describe("resolveKindChoice", () => {
  it("applies the preset settings for a kind", () => {
    const c = resolveKindChoice("anime", []);
    const p = getKindPreset("anime");
    expect(c.kind).toBe("anime");
    expect(c.crf).toBe(p.crf ?? null);
    expect(c.options).toEqual([]);
  });

  it("applies the CRF and preset of toggled options", () => {
    const c = resolveKindChoice("anime", ["crf-17", "preset-medium"]);
    expect(c.crf).toBe(17);
    expect(c.preset).toBe("medium");
    expect(c.options).toEqual(["crf-17", "preset-medium"]);
    const s = resolveKindChoice("series", ["crf-20-slow"]);
    expect(s).toMatchObject({ crf: 20, preset: "slow" });
  });

  it("drops ids the kind does not offer", () => {
    expect(resolveKindChoice("music", ["crf-17", "audio-flac"]).options).toEqual(["audio-flac"]);
  });
});

describe("toggleKindOption", () => {
  it("toggles on and off", () => {
    expect(toggleKindOption("anime", [], "8bit")).toEqual(["8bit"]);
    expect(toggleKindOption("anime", ["8bit"], "8bit")).toEqual([]);
  });
  it("turning one option of a group on turns the others off", () => {
    expect(toggleKindOption("anime", ["crf-17", "8bit"], "crf-22")).toEqual(["8bit", "crf-22"]);
  });
  it("ignores unknown ids", () => {
    expect(toggleKindOption("anime", ["8bit"], "nope")).toEqual(["8bit"]);
  });
});

describe("reduceKindKey", () => {
  const start = { cursor: 0, toggled: {} };
  it("moves the cursor within bounds", () => {
    const down = reduceKindKey(start, "", { downArrow: true }, candidates);
    expect(down.state.cursor).toBe(1);
    expect(reduceKindKey(start, "", { upArrow: true }, candidates).state.cursor).toBe(0);
  });
  it("toggles options of the highlighted kind on and off by number", () => {
    const first = getKindPreset("movie").options[0]?.id;
    const on = reduceKindKey(start, "1", {}, candidates);
    expect(on.state.toggled.movie).toEqual([first]);
    expect(reduceKindKey(on.state, "1", {}, candidates).state.toggled.movie).toEqual([]);
    // out-of-range number is ignored
    expect(reduceKindKey(start, "9", {}, candidates).state).toEqual(start);
  });
  it("number keys in the same group replace each other", () => {
    // movie options 1 and 2 are both CRF choices
    const a = reduceKindKey(start, "1", {}, candidates).state;
    const b = reduceKindKey(a, "2", {}, candidates).state;
    expect(b.toggled.movie).toEqual(["crf-22"]);
  });
  it("does not mutate the input state", () => {
    const s0 = { cursor: 0, toggled: { movie: ["8bit"] } };
    reduceKindKey(s0, "1", {}, candidates);
    expect(s0.toggled.movie).toEqual(["8bit"]);
  });
  it("reports confirm and cancel", () => {
    expect(reduceKindKey(start, "", { return: true }, candidates).action).toBe("confirm");
    expect(reduceKindKey(start, "", { escape: true }, candidates).action).toBe("cancel");
  });
});

describe("initialKindPanelState", () => {
  it("pre-ticks remembered options", () => {
    expect(initialKindPanelState({ anime: ["crf-17"], movie: [] })).toEqual({
      cursor: 0,
      toggled: { anime: ["crf-17"] },
    });
    expect(initialKindPanelState(undefined)).toEqual({ cursor: 0, toggled: {} });
  });
});

describe("KindPanel", () => {
  it("pre-highlights the suggested kind and shows its reason and options", () => {
    const { lastFrame } = render(
      React.createElement(KindPanel, { candidates, onConfirm: vi.fn(), onCancel: vi.fn() }),
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("What are you encoding?");
    expect(frame).toContain("feature-length, single file");
    expect(frame).toMatch(/▶ \S*\s*Movies/);
    expect(frame).toContain("(suggested)");
    expect(frame).toContain("Options for Movies");
    expect(frame).toContain("[ ] 1.");
    expect(frame).toContain("--option crf-18");
  });
});
