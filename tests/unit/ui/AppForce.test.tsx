/**
 * "Encode anyway" (force) in the TUI: the startup hint, /force, the settings
 * row, and that the batch is planned and started with force on.
 *
 * useBatch is replaced with a recorder so the test sees the options the App
 * passes (the real hook reads them from a ref when encoding starts).
 */
import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import React from "react";
import { render } from "ink-testing-library";
import { patchInkStdin, keyboard, waitForFrame, tick, KEY } from "../../helpers/ink.js";
import { batchFile } from "../../helpers/uiFixtures.js";
import type { BatchOptions, BatchFile } from "../../../src/ui/hooks/useBatch.js";

const h = vi.hoisted(() => ({
  detect: vi.fn(),
  options: [] as unknown[],
  applyProfile: vi.fn(),
  startEncoding: vi.fn(),
  files: [] as unknown[],
}));

vi.mock("../../../src/core/ffmpeg/capabilities.js", async (orig) => {
  const real = await orig<typeof import("../../../src/core/ffmpeg/capabilities.js")>();
  return { ...real, detectCapabilities: h.detect };
});

vi.mock("../../../src/platform/terminal.js", () => ({
  restoreTerminal: vi.fn(),
  enableMouse: vi.fn(),
  disableMouse: vi.fn(),
  hideCursor: vi.fn(),
  showCursor: vi.fn(),
}));

vi.mock("../../../src/ui/hooks/useBatch.js", async (orig) => {
  const real = await orig<typeof import("../../../src/ui/hooks/useBatch.js")>();
  const { batchState: state } = await import("../../helpers/uiFixtures.js");
  return {
    ...real,
    useBatch: (options: BatchOptions) => {
      h.options.push(options);
      return {
        state: state(h.files as BatchFile[], { rootDir: "/media/Show" }),
        startScan: () => Promise.resolve(h.files),
        applyProfile: h.applyProfile,
        startEncoding: h.startEncoding,
        abort: () => Promise.resolve(),
        reset: () => undefined,
        lastSummary: () => null,
      };
    },
  };
});

import { App } from "../../../src/ui/App.js";

const FAKE_CAPS = {
  version: { major: 7, minor: 1, patch: 0, raw: "7.1" },
  hasLibx265: true,
  fpsModeFlag: "-fps_mode",
  fpsModeValue: "passthrough",
};

const lastOptions = (): BatchOptions => h.options[h.options.length - 1] as BatchOptions;

beforeAll(() => {
  patchInkStdin();
});

beforeEach(() => {
  h.detect.mockReset();
  h.detect.mockResolvedValue(FAKE_CAPS);
  h.options.length = 0;
  h.applyProfile.mockReset();
  h.startEncoding.mockReset();
  // The fixture is 1080p H.264 at bpp 0.04: judged marginal (already low bitrate).
  h.files = [batchFile("/media/Show/Show.S01E01.mkv"), batchFile("/media/Show/Show.S01E02.mkv")];
  h.startEncoding.mockImplementation(() => Promise.resolve(h.files));
});

async function start() {
  const r = render(
    <App
      rootDir="/media/Show"
      version="9.9.9"
      folderMemory={{ load: () => null, save: vi.fn() }}
    />,
  );
  const kb = keyboard(r.stdin);
  await waitForFrame(r.lastFrame, (f) => f.includes("Analysis:"));
  // Wait for FFmpeg detection and the first plan, so later calls are ours.
  await vi.waitFor(() => {
    expect(h.applyProfile).toHaveBeenCalledTimes(1);
  });
  await tick(100);
  return { ...r, kb };
}

describe("App: Encode anyway (force)", () => {
  it("hints at /force when every file is marginal, and starts force off", async () => {
    const r = await start();
    const frame = r.lastFrame() ?? "";
    expect(frame).toContain("0 encode");
    expect(frame).toContain("2 marginal");
    expect(frame).toContain("already small or efficient");
    expect(frame).toContain("/force");
    expect(lastOptions().force).toBe(false);
    r.unmount();
  });

  it("/force re-plans with force, and /encode then starts the batch with force on", async () => {
    const r = await start();
    r.kb.write("/force\r");
    await waitForFrame(r.lastFrame, (f) => f.includes("Encode anyway: on"));
    expect(r.lastFrame()).toContain("2 of 2 files recommended for encoding");
    expect(h.applyProfile).toHaveBeenLastCalledWith(
      expect.anything(),
      FAKE_CAPS,
      expect.objectContaining({ force: true }),
    );
    await vi.waitFor(() => {
      expect(lastOptions().force).toBe(true);
    });

    let forceAtStart: boolean | undefined;
    h.startEncoding.mockImplementation(() => {
      forceAtStart = lastOptions().force;
      return Promise.resolve(h.files);
    });
    r.kb.write("/encode\r");
    await waitForFrame(r.lastFrame, (f) => f.includes("Select Files to Encode"));
    await tick(200);
    await r.kb.press(KEY.enter);
    await waitForFrame(r.lastFrame, (f) => f.includes("Encode Confirmation"));
    await tick(200);
    await r.kb.press("y");
    await vi.waitFor(() => {
      expect(h.startEncoding).toHaveBeenCalledTimes(1);
    });
    expect(h.startEncoding.mock.calls[0]?.[0]).toEqual([0, 1]);
    expect(forceAtStart).toBe(true);

    // And back off again.
    r.kb.write("/force\r");
    await waitForFrame(r.lastFrame, (f) => f.includes("Encode anyway: off"));
    await vi.waitFor(() => {
      expect(lastOptions().force).toBe(false);
    });
    r.unmount();
  }, 20000);

  it("the settings row turns force on and re-plans with it", async () => {
    const r = await start();
    r.kb.write("/settings\r");
    await waitForFrame(r.lastFrame, (f) => f.includes("Encode anyway (force)"));
    await tick(200);
    await r.kb.press(KEY.down, KEY.down, KEY.down, KEY.down, KEY.space);
    await waitForFrame(r.lastFrame, (f) => /Encode anyway \(force\)\s+on/.test(f));
    await r.kb.press("s");
    await waitForFrame(r.lastFrame, (f) => f.includes("Settings updated. Encode anyway: on."));
    expect(h.applyProfile).toHaveBeenLastCalledWith(
      expect.anything(),
      FAKE_CAPS,
      expect.objectContaining({ force: true }),
    );
    await vi.waitFor(() => {
      expect(lastOptions().force).toBe(true);
    });
    r.unmount();
  }, 20000);

  it("/force is listed in /help", async () => {
    const r = await start();
    r.kb.write("/help\r");
    await waitForFrame(r.lastFrame, (f) => f.includes("Toggle “Encode anyway”"));
    r.unmount();
  });
});
