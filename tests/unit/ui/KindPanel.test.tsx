import { describe, it, expect, vi } from "vitest";
import React from "react";
import { render } from "ink-testing-library";
import {
  KindPanel,
  reduceKindKey,
  resolveKindChoice,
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
    expect(c.suggestions).toEqual([]);
  });

  it("applies the CRF from a toggled suggestion", () => {
    const p = getKindPreset("anime");
    const idx = p.suggestions.findIndex((s) => /CRF\s*(to\s*)?\d/i.test(s));
    expect(idx).toBeGreaterThanOrEqual(0);
    const c = resolveKindChoice("anime", [idx]);
    expect(c.suggestions).toHaveLength(1);
    expect(c.crf).not.toBe(p.crf);
  });
});

describe("reduceKindKey", () => {
  const start = { cursor: 0, toggled: {} };
  it("moves the cursor within bounds", () => {
    const down = reduceKindKey(start, "", { downArrow: true }, candidates);
    expect(down.state.cursor).toBe(1);
    expect(reduceKindKey(start, "", { upArrow: true }, candidates).state.cursor).toBe(0);
  });
  it("toggles suggestions of the highlighted kind on and off", () => {
    const on = reduceKindKey(start, "1", {}, candidates);
    expect(on.state.toggled["movie"]).toEqual([0]);
    expect(reduceKindKey(on.state, "1", {}, candidates).state.toggled["movie"]).toEqual([]);
    // out-of-range number is ignored
    expect(reduceKindKey(start, "9", {}, candidates).state).toEqual(start);
  });
  it("reports confirm and cancel", () => {
    expect(reduceKindKey(start, "", { return: true }, candidates).action).toBe("confirm");
    expect(reduceKindKey(start, "", { escape: true }, candidates).action).toBe("cancel");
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
  });
});
