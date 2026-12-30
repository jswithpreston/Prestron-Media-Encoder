import { describe, it, expect } from "vitest";
import { isResumeNote } from "../../../src/cli/batchRunner.js";

describe("isResumeNote", () => {
  it("matches the segment encoder's resume line", () => {
    expect(isResumeNote("resumed: reused 3 of 12 verified segment(s)")).toBe(true);
  });
  it("does not match ordinary warnings", () => {
    expect(isResumeNote("not resumable, encoding the whole file: no keyframes")).toBe(false);
    expect(isResumeNote("Source has several audio streams; only the first is kept.")).toBe(false);
  });
});
