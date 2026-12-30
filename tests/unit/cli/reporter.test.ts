import { describe, it, expect } from "vitest";
import { Reporter, NDJSON_SCHEMA_VERSION } from "../../../src/cli/reporter.js";
import type { EncodeProgress } from "../../../src/core/ffmpeg/progressParser.js";
import type { BatchRunSummary, FileRunResult } from "../../../src/cli/batchRunner.js";

function prog(pct: number): EncodeProgress {
  return { outTimeSecs: pct, fps: 24, speed: 2, totalSizeBytes: pct * 10, percentDone: pct };
}

function harness(o: { json?: boolean; quiet?: boolean; isTty?: boolean; now?: () => number }) {
  const out: string[] = [];
  const err: string[] = [];
  const r = new Reporter({
    json: o.json ?? false,
    quiet: o.quiet ?? false,
    isTty: o.isTty ?? false,
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    ...(o.now ? { now: o.now } : {}),
  });
  return { r, out, err };
}

const result: FileRunResult = {
  index: 0,
  sourcePath: "/m/a.mkv",
  outputPath: "/m/Prestron-Encoded/a.mkv",
  status: "done",
  sourceSizeBytes: 1000,
  outputSizeBytes: 400,
};

const summary: BatchRunSummary = {
  results: [result],
  aborted: false,
  unprocessed: 0,
  batchStatus: "done",
  done: 1,
  failed: 0,
  skipped: 0,
  interrupted: 0,
  doneSourceBytes: 1000,
  doneOutputBytes: 400,
};

describe("non-TTY text progress", () => {
  it("prints one line per ~10% and never uses carriage returns", () => {
    const { r, out } = harness({ isTty: false });
    r.batchStart("/m", 1);
    r.fileStart(0, "/m/a.mkv", "/m/o.mkv");
    for (let p = 1; p <= 100; p++) r.progress(0, "/m/a.mkv", prog(p));
    const text = out.join("");
    expect(text).not.toContain("\r");
    const lines = text.split("\n").filter((l) => l.includes("%"));
    expect(lines.length).toBeLessThanOrEqual(10);
    expect(lines.length).toBeGreaterThanOrEqual(9);
  });

  it("TTY mode rewrites a single line with carriage returns", () => {
    const { r, out } = harness({ isTty: true });
    r.fileStart(0, "/m/a.mkv", "/m/o.mkv");
    r.progress(0, "/m/a.mkv", prog(5));
    expect(out.join("")).toContain("\r");
  });
});

describe("--json NDJSON", () => {
  it("emits versioned, parseable events on stdout and keeps logs on stderr", () => {
    let t = 0;
    const { r, out, err } = harness({ json: true, now: () => t });
    r.info("a human log line");
    r.batchStart("/m", 1);
    r.fileStart(0, "/m/a.mkv", "/m/o.mkv");
    for (let p = 1; p <= 100; p++) {
      t += 100; // 10 progress frames per second
      r.progress(0, "/m/a.mkv", prog(p));
    }
    r.fileEnd(result);
    r.summary(summary, { probeFailures: 0, outputDirs: ["/m/Prestron-Encoded"], exitCode: 0 });

    const events = out
      .join("")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(events.every((e) => e["schemaVersion"] === NDJSON_SCHEMA_VERSION)).toBe(true);
    expect(events.map((e) => e["event"])).toEqual(
      expect.arrayContaining(["batch_start", "file_start", "progress", "file_end", "batch_end"]),
    );
    // throttled: 100 frames over 10 s at 1 event/s (+ the final 100%)
    expect(events.filter((e) => e["event"] === "progress").length).toBeLessThan(15);
    expect(events.find((e) => e["event"] === "file_end")).toMatchObject({
      status: "done",
      sourceBytes: 1000,
      outputBytes: 400,
    });
    expect(events.find((e) => e["event"] === "batch_end")).toMatchObject({
      status: "done",
      done: 1,
      savedBytes: 600,
      exitCode: 0,
    });
    expect(err.join("")).toContain("a human log line");
    expect(out.join("")).not.toContain("a human log line");
  });

  it("counts probe failures in the batch_end failed count", () => {
    const { r, out } = harness({ json: true });
    r.summary(summary, { probeFailures: 2, outputDirs: [], exitCode: 1 });
    expect(JSON.parse(out.join("").trim())).toMatchObject({ failed: 2, exitCode: 1 });
  });
});

describe("--quiet", () => {
  it("prints only the summary line and errors", () => {
    const { r, out, err } = harness({ quiet: true });
    r.info("chatty");
    r.fileStart(0, "/m/a.mkv", "/m/o.mkv");
    r.progress(0, "/m/a.mkv", prog(50));
    r.fileEnd(result);
    r.summary(summary, { probeFailures: 0, outputDirs: ["/x"], exitCode: 0 });
    expect(out.join("")).toBe("Done: 1  Failed: 0  Skipped: 0\n");
    expect(err.join("")).toBe("");
  });

  it("savings come from done files only", () => {
    const { r, out } = harness({});
    r.summary(
      { ...summary, skipped: 3, doneSourceBytes: 1_000_000, doneOutputBytes: 500_000 },
      { probeFailures: 0, outputDirs: [], exitCode: 0 },
    );
    expect(out.join("")).toContain("saved 488.3 KB (50.0% smaller)");
  });
});

describe("informational notes", () => {
  const withNote: FileRunResult = {
    ...result,
    notes: ["resumed: reused 2 of 5 verified segment(s)"],
    warnings: ["real problem"],
  };

  it("text mode prints notes as 'note:' lines, not warnings", () => {
    const { r, out } = harness({});
    r.fileEnd(withNote);
    const text = out.join("");
    expect(text).toContain("  note: a.mkv: resumed: reused 2 of 5 verified segment(s)");
    expect(text).not.toMatch(/warning: .*reused/);
    expect(text).toContain("warning: a.mkv: real problem");
  });

  it("--quiet hides notes", () => {
    const { r, out } = harness({ quiet: true });
    r.fileEnd(withNote);
    expect(out.join("")).not.toContain("note:");
  });

  it("JSON file_end carries notes in an additive field, separate from warnings", () => {
    const { r, out } = harness({ json: true });
    r.fileEnd(withNote);
    const ev = JSON.parse(out.join("").trim()) as Record<string, unknown>;
    expect(ev["schemaVersion"]).toBe(NDJSON_SCHEMA_VERSION);
    expect(ev["notes"]).toEqual(["resumed: reused 2 of 5 verified segment(s)"]);
    expect(ev["warnings"]).toEqual(["real problem"]);
  });

  it("omits the notes field when there are none", () => {
    const { r, out } = harness({ json: true });
    r.fileEnd(result);
    const ev = JSON.parse(out.join("").trim()) as Record<string, unknown>;
    expect(ev).not.toHaveProperty("notes");
  });
});
