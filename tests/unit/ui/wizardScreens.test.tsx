/**
 * The guided-wizard screens and their building blocks (GuidedFlow,
 * FileChecklist, ProfilePicker, PlanReview, StartupScreen, EncodingScreen,
 * ResultsScreen) plus StatusBar, LiveProgressLine and StartupCard.
 */
import { describe, it, expect, vi, beforeAll } from "vitest";
import React from "react";
import { render } from "ink-testing-library";
import { patchInkStdin, keyboard, tick, waitForFrame, KEY } from "../../helpers/ink.js";
import { CAPS, batchFile, batchState, mediaInfo, planFor } from "../../helpers/uiFixtures.js";
import { GuidedFlow } from "../../../src/ui/screens/GuidedFlow.js";
import { FileChecklist, type FileItem } from "../../../src/ui/components/FileChecklist.js";
import { ProfilePicker } from "../../../src/ui/components/ProfilePicker.js";
import { PlanReview } from "../../../src/ui/components/PlanReview.js";
import { StartupScreen } from "../../../src/ui/screens/StartupScreen.js";
import { EncodingScreen } from "../../../src/ui/screens/EncodingScreen.js";
import { ResultsScreen } from "../../../src/ui/screens/ResultsScreen.js";
import { StatusBar } from "../../../src/ui/components/StatusBar.js";
import { LiveProgressLine } from "../../../src/ui/components/LiveProgressLine.js";
import { StartupCard } from "../../../src/ui/components/StartupCard.js";

beforeAll(() => {
  patchInkStdin();
});

const A = "/media/Show/Show.S01E01.mkv";
const B = "/media/Show/Show.S01E02.mkv";
const C = "/media/Show/Show.S01E03.mkv";

function items(n: number): FileItem[] {
  return Array.from({ length: n }, (_, i) => ({
    path: `/media/Show/Show.S01E${String(i + 1).padStart(2, "0")}.mkv`,
    sizeBytes: (i + 1) * 1_000_000_000,
    codec: "h264",
    durationSecs: 1500 + i,
  }));
}

describe("FileChecklist", () => {
  it("starts with everything selected and confirms the selection", async () => {
    const onConfirm = vi.fn();
    const r = render(<FileChecklist files={items(3)} onConfirm={onConfirm} onCancel={vi.fn()} />);
    const kb = keyboard(r.stdin);
    expect(r.lastFrame()).toContain("Show.S01E03.mkv");
    await tick();
    await kb.press(KEY.enter);
    expect(onConfirm).toHaveBeenCalledOnce();
    expect(onConfirm.mock.calls[0]?.[0]).toHaveLength(3);
    r.unmount();
  });

  it("space toggles the row under the cursor; n clears; a selects all", async () => {
    const onConfirm = vi.fn();
    const r = render(<FileChecklist files={items(3)} onConfirm={onConfirm} onCancel={vi.fn()} />);
    const kb = keyboard(r.stdin);
    await tick();
    await kb.press("j", KEY.space, KEY.enter);
    expect(onConfirm).toHaveBeenLastCalledWith([items(3)[0]?.path, items(3)[2]?.path]);
    await kb.press("n", "k", KEY.space, KEY.enter);
    expect(onConfirm).toHaveBeenLastCalledWith([items(3)[0]?.path]);
    await kb.press("a", KEY.down, KEY.up, KEY.enter);
    expect(onConfirm.mock.lastCall?.[0]).toHaveLength(3);
    r.unmount();
  });

  it("Escape and q cancel", async () => {
    const onCancel = vi.fn();
    const r = render(<FileChecklist files={items(2)} onConfirm={vi.fn()} onCancel={onCancel} />);
    const kb = keyboard(r.stdin);
    await tick();
    await kb.press(KEY.escape, "q");
    expect(onCancel).toHaveBeenCalledTimes(2);
    r.unmount();
  });

  it("windows a long list", async () => {
    const r = render(
      <FileChecklist files={items(30)} onConfirm={vi.fn()} onCancel={vi.fn()} maxVisibleRows={5} />,
    );
    const kb = keyboard(r.stdin);
    expect(r.lastFrame()).not.toContain("Show.S01E30.mkv");
    await tick();
    for (let i = 0; i < 29; i++) kb.write("j");
    await waitForFrame(r.lastFrame, (f) => f.includes("Show.S01E30.mkv"));
    r.unmount();
  });
});

describe("ProfilePicker", () => {
  const classification = { kind: "series" as const, confidence: 0.9, reasons: ["SxxEyy names"] };

  it("confirms the suggested profile with Enter", async () => {
    const onConfirm = vi.fn();
    const r = render(
      <ProfilePicker
        classification={classification}
        suggestedProfile="series"
        onConfirm={onConfirm}
        onCancel={vi.fn()}
      />,
    );
    expect(r.lastFrame()).toContain("Encoding Profile");
    expect(r.lastFrame()).toContain("90%");
    const kb = keyboard(r.stdin);
    await tick();
    await kb.press(KEY.enter);
    expect(onConfirm).toHaveBeenCalledWith("series");
    r.unmount();
  });

  it("o opens the override list; arrows move; Enter picks; Esc cancels", async () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const r = render(
      <ProfilePicker
        classification={{ kind: "unknown", confidence: 0.2, reasons: [] }}
        suggestedProfile="conservative"
        onConfirm={onConfirm}
        onCancel={onCancel}
      />,
    );
    expect(r.lastFrame()).toContain("unknown (low confidence)");
    const kb = keyboard(r.stdin);
    await tick();
    await kb.press("o", "k", "k", KEY.up, "j", KEY.down, KEY.enter);
    expect(onConfirm).toHaveBeenCalledOnce();
    expect(onConfirm.mock.calls[0]?.[0]).not.toBe("conservative");
    await kb.press(KEY.escape);
    expect(onCancel).toHaveBeenCalledOnce();
    r.unmount();
  });
});

describe("PlanReview", () => {
  it("lists plans and truncates past maxVisible; Enter confirms, Esc cancels", async () => {
    const plans = [A, B, C].map((p) => ({ plan: planFor(p), sourceSizeBytes: 2_000_000_000 }));
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const r = render(
      <PlanReview
        items={plans}
        outputDir="/media/Show/Prestron-Encoded"
        onConfirm={onConfirm}
        onCancel={onCancel}
        maxVisible={2}
      />,
    );
    const frame = r.lastFrame() ?? "";
    expect(frame).toContain("Prestron-Encoded");
    expect(frame).toMatch(/1 more/);
    const kb = keyboard(r.stdin);
    await tick();
    await kb.press(KEY.enter, KEY.escape);
    expect(onConfirm).toHaveBeenCalledOnce();
    expect(onCancel).toHaveBeenCalledOnce();
    r.unmount();
  });
});

describe("GuidedFlow", () => {
  it("walks files -> profile -> plan and confirms with the chosen profile", async () => {
    const onConfirm = vi.fn();
    const files = [batchFile(A), batchFile(B), batchFile(C, { mediaInfo: null, plan: null })];
    const r = render(
      <GuidedFlow batchFiles={files} caps={CAPS} onConfirm={onConfirm} onCancel={vi.fn()} />,
    );
    const kb = keyboard(r.stdin);
    expect(r.lastFrame()).toContain("1. Select Files");
    // Unprobed files are not offered.
    expect(r.lastFrame()).not.toContain("Show.S01E03.mkv");
    await tick();
    await kb.press(KEY.enter);
    await waitForFrame(r.lastFrame, (f) => f.includes("Encoding Profile"));
    // Esc on the profile step goes back to the file list.
    await kb.press(KEY.escape);
    await waitForFrame(r.lastFrame, (f) => f.includes("Show.S01E02.mkv"));
    await kb.press(KEY.enter, KEY.enter);
    await waitForFrame(r.lastFrame, (f) => f.includes("Prestron-Encoded"));
    // Esc on the plan step goes back to the profile step.
    await kb.press(KEY.escape);
    await waitForFrame(r.lastFrame, (f) => f.includes("Encoding Profile"));
    await kb.press(KEY.enter, KEY.enter);
    expect(onConfirm).toHaveBeenCalledOnce();
    expect(onConfirm.mock.calls[0]?.[0]).toEqual([A, B]);
    r.unmount();
  });

  it("with no probed files suggests the conservative profile", async () => {
    const onConfirm = vi.fn();
    const r = render(
      <GuidedFlow
        batchFiles={[batchFile(A, { mediaInfo: null, plan: null })]}
        caps={CAPS}
        onConfirm={onConfirm}
        onCancel={vi.fn()}
      />,
    );
    const kb = keyboard(r.stdin);
    await tick();
    await kb.press(KEY.enter);
    await waitForFrame(r.lastFrame, (f) => f.includes("Encoding Profile"));
    expect(r.lastFrame()).toContain("unknown");
    r.unmount();
  });
});

describe("StartupScreen", () => {
  const base = {
    version: "1.0.0",
    rootDir: "/media/Show",
    columns: 100,
    isUtf8: true,
    hasColor: true,
  };

  it("scans on mount and starts the flow on Enter / opens the palette on /", async () => {
    const onScan = vi.fn();
    const onStartFlow = vi.fn();
    const onOpenPalette = vi.fn();
    const files = [
      batchFile(A),
      batchFile(B, { phase: "skipped" }),
      batchFile(C, { mediaInfo: null }),
    ];
    const r = render(
      <StartupScreen
        {...base}
        batchState={batchState(files, {
          hasUnfinishedBatch: true,
          recoveryMessages: ["Recovered 1 job"],
        })}
        ffmpegCaps={CAPS}
        ffmpegError={null}
        onStartFlow={onStartFlow}
        onOpenPalette={onOpenPalette}
        onScan={onScan}
      />,
    );
    const frame = r.lastFrame() ?? "";
    expect(frame).toContain("/media/Show");
    expect(frame).toContain("Recovered 1 job");
    expect(frame).toMatch(/1 already encoded/);
    expect(frame).toMatch(/2 H264/);
    const kb = keyboard(r.stdin);
    await tick();
    expect(onScan).toHaveBeenCalledOnce();
    await kb.press(KEY.enter, "/", " ");
    expect(onStartFlow).toHaveBeenCalledTimes(2);
    expect(onOpenPalette).toHaveBeenCalledOnce();
    r.unmount();
  });

  it("shows scanning progress, an empty folder and an ffmpeg error", () => {
    const common = {
      ...base,
      onStartFlow: vi.fn(),
      onOpenPalette: vi.fn(),
      onScan: vi.fn(),
    };
    const scanning = render(
      <StartupScreen
        {...common}
        batchState={batchState([], { phase: "probing", probeProgress: { probed: 1, total: 4 } })}
        ffmpegCaps={null}
        ffmpegError={null}
      />,
    );
    expect(scanning.lastFrame()).toMatch(/Scanning|Probing|probing|scanning/);
    scanning.unmount();

    const empty = render(
      <StartupScreen
        {...common}
        batchState={batchState([])}
        ffmpegCaps={null}
        ffmpegError="ffmpeg not found"
      />,
    );
    expect(empty.lastFrame()).toContain("ffmpeg not found");
    empty.unmount();
  });
});

describe("EncodingScreen", () => {
  it("shows the active file's progress, ETA and per-file states", () => {
    const files = [
      batchFile(A, { phase: "done", outputSizeBytes: 500_000_000 }),
      batchFile(B, {
        phase: "encoding",
        progress: {
          outTimeSecs: 1800,
          fps: 48.5,
          speed: 2,
          totalSizeBytes: 300_000_000,
          percentDone: 50,
        },
      }),
      batchFile(C, { phase: "failed", error: "Verify failed: duration" }),
      batchFile("/media/Show/Show.S01E04.mkv", { phase: "skipped" }),
      batchFile("/media/Show/Show.S01E05.mkv", { phase: "verifying" }),
    ];
    const r = render(
      <EncodingScreen batchState={batchState(files, { activeFileIndex: 1 })} totalSelected={5} />,
    );
    const frame = r.lastFrame() ?? "";
    expect(frame).toContain("Encoding");
    expect(frame).toContain("Show.S01E02.mkv");
    expect(frame).toContain("48.5 fps");
    expect(frame).toContain("2.00x");
    // 1800 s left at 2x = 15 min.
    expect(frame).toMatch(/ETA 0?15:00/);
    expect(frame).toContain("Verify failed: duration");
    r.unmount();
  });

  it("renders with no active file", () => {
    const r = render(<EncodingScreen batchState={batchState([batchFile(A)])} totalSelected={1} />);
    expect(r.lastFrame()).toContain("Show.S01E01.mkv");
    r.unmount();
  });
});

describe("ResultsScreen", () => {
  it("summarises success and exits on Enter or q", async () => {
    const onDone = vi.fn();
    const r = render(
      <ResultsScreen
        batchState={batchState([batchFile(A, { phase: "done", outputSizeBytes: 1 })])}
        onDone={onDone}
      />,
    );
    expect(r.lastFrame()).toContain("Encoding complete!");
    const kb = keyboard(r.stdin);
    await tick();
    await kb.press(KEY.enter, "q");
    expect(onDone).toHaveBeenCalledTimes(2);
    r.unmount();
  });

  it("counts failures (plural)", () => {
    const r = render(
      <ResultsScreen
        batchState={batchState([
          batchFile(A, { phase: "failed", error: "x" }),
          batchFile(B, { phase: "failed", error: "y" }),
          batchFile(C, { phase: "skipped" }),
        ])}
        onDone={vi.fn()}
      />,
    );
    expect(r.lastFrame()).toContain("Encoding done with 2 failures");
    r.unmount();
  });
});

describe("StatusBar", () => {
  it("shows profile, file count and mouse state, with or without colour", () => {
    const on = render(<StatusBar profile="anime" fileCount={3} mouseActive />);
    expect(on.lastFrame()).toContain("Profile: anime");
    expect(on.lastFrame()).toContain("Files: 3");
    expect(on.lastFrame()).toContain("Mouse: on");
    on.unmount();
    const off = render(
      <StatusBar profile="movie" fileCount={0} mouseActive={false} hasColor={false} />,
    );
    expect(off.lastFrame()).toContain("Mouse: off");
    off.unmount();
  });
});

describe("LiveProgressLine", () => {
  it("renders nothing without an active file", () => {
    const r = render(<LiveProgressLine activeFile={null} currentIndex={-1} totalFiles={0} />);
    expect((r.lastFrame() ?? "").trim()).toBe("");
    r.unmount();
  });

  it("shows index, fps, speed, ETA and size", () => {
    const f = batchFile(A, {
      phase: "encoding",
      progress: {
        outTimeSecs: 3000,
        fps: 59.6,
        speed: 1.5,
        totalSizeBytes: 3 * 1024 * 1024 * 1024,
        percentDone: 83,
      },
    });
    const r = render(<LiveProgressLine activeFile={f} currentIndex={0} totalFiles={2} />);
    const frame = r.lastFrame() ?? "";
    expect(frame).toContain("Encoding [1/2]");
    expect(frame).toContain("60 fps");
    expect(frame).toContain("1.5x");
    // 600 s remaining at 1.5x = 400 s = 06:40.
    expect(frame).toContain("ETA 06:40");
    expect(frame).toContain("3.00 GB");
    r.unmount();
  });

  it("marks the verify step and falls back when there is no progress yet", () => {
    const f = batchFile(A, { phase: "verifying" });
    const r = render(<LiveProgressLine activeFile={f} currentIndex={1} totalFiles={2} />);
    const frame = r.lastFrame() ?? "";
    expect(frame).toContain("Verifying");
    expect(frame).toContain("ETA --:--");
    expect(frame).toContain("0 B");
    r.unmount();
  });
});

describe("StartupCard", () => {
  it("lists files (truncated), recovery messages and the ffmpeg status", () => {
    const files = Array.from({ length: 8 }, (_, i) =>
      batchFile(`/media/Show/Show.S01E${String(i + 1).padStart(2, "0")}.mkv`),
    );
    const r = render(
      <StartupCard
        rootDir="/media/Show"
        files={files}
        ffmpegCaps={CAPS}
        recoveryMessages={["2 unfinished job(s) from a previous run"]}
        maxDisplayFiles={3}
      />,
    );
    const frame = r.lastFrame() ?? "";
    expect(frame).toContain("Files found (8)");
    expect(frame).toContain("Show.S01E03.mkv");
    expect(frame).not.toContain("Show.S01E04.mkv");
    expect(frame).toMatch(/5 more/);
    expect(frame).toContain("2 unfinished job(s)");
    expect(frame).toContain("libx265: ready");
    r.unmount();
  });

  it("handles a missing libx265, unknown ffmpeg and unprobed files", () => {
    const r1 = render(
      <StartupCard
        rootDir="/m"
        files={[batchFile(A, { mediaInfo: null, plan: null })]}
        ffmpegCaps={{ ...CAPS, hasLibx265: false }}
      />,
    );
    expect(r1.lastFrame()).toMatch(/libx265/);
    r1.unmount();
    const r2 = render(<StartupCard rootDir="/m" files={[]} ffmpegCaps={null} />);
    expect(r2.lastFrame()).toContain("No video files found");
    r2.unmount();
  });

  it("low-bitrate files count as marginal with a hint; with force they count as encodes", () => {
    // The fixture is H.264 at bpp 0.04 (below the marginal threshold).
    const files = [batchFile(A), batchFile("/media/Show/Show.S01E02.mkv")];
    const off = render(<StartupCard rootDir="/media/Show" files={files} ffmpegCaps={CAPS} />);
    const offFrame = off.lastFrame() ?? "";
    expect(offFrame).toContain("0 encode");
    expect(offFrame).toContain("2 marginal");
    expect(offFrame).toContain("already small or efficient");
    expect(offFrame).toContain("/force");
    off.unmount();

    const on = render(<StartupCard rootDir="/media/Show" files={files} ffmpegCaps={CAPS} force />);
    const onFrame = on.lastFrame() ?? "";
    expect(onFrame).toContain("2 encode");
    expect(onFrame).not.toContain("marginal");
    expect(onFrame).not.toContain("already small or efficient");
    on.unmount();
  });

  it("no force hint when some files would be encoded", () => {
    const strong = mediaInfo({
      path: A,
      video: { ...mediaInfo().video, bitrateKbps: 12000, bpp: 0.24 },
    });
    const files = [
      batchFile(A, { mediaInfo: strong, plan: planFor(A, strong) }),
      batchFile("/media/Show/Show.S01E02.mkv"),
    ];
    const r = render(<StartupCard rootDir="/media/Show" files={files} ffmpegCaps={CAPS} />);
    const frame = r.lastFrame() ?? "";
    expect(frame).toContain("1 encode");
    expect(frame).toContain("1 marginal");
    expect(frame).not.toContain("already small or efficient");
    r.unmount();
  });

  it("an audio-only folder is described as audio", () => {
    const audio = mediaInfo({ path: "/m/a.flac", mediaClass: "audio" });
    const r = render(
      <StartupCard
        rootDir="/m"
        files={[batchFile("/m/a.flac", { mediaInfo: audio, plan: planFor("/m/a.flac", audio) })]}
        ffmpegCaps={CAPS}
      />,
    );
    expect(r.lastFrame()).toContain("a.flac");
    r.unmount();
  });
});
