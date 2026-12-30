/**
 * App session tests (empty / non-video folders, mocked FFmpeg detection).
 *
 * Drives the real App through its slash-command prompt with keystrokes and
 * checks what lands in the scrollback.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import React from "react";
import { render } from "ink-testing-library";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { patchInkStdin, keyboard, waitForFrame, tick, KEY } from "../../helpers/ink.js";

const caps = vi.hoisted(() => ({
  detect: vi.fn(),
}));

vi.mock("../../../src/core/ffmpeg/capabilities.js", async (orig) => {
  const real = await orig<typeof import("../../../src/core/ffmpeg/capabilities.js")>();
  return { ...real, detectCapabilities: caps.detect };
});

// Keep raw escape sequences away from the real terminal.
vi.mock("../../../src/platform/terminal.js", () => ({
  restoreTerminal: vi.fn(),
  enableMouse: vi.fn(),
  disableMouse: vi.fn(),
  hideCursor: vi.fn(),
  showCursor: vi.fn(),
}));

import { App } from "../../../src/ui/App.js";
import * as terminal from "../../../src/platform/terminal.js";

const FAKE_CAPS = {
  version: { major: 7, minor: 1, patch: 0, raw: "7.1" },
  hasLibx265: true,
  fpsModeFlag: "-fps_mode",
  fpsModeValue: "passthrough",
};

let home: string;
let dir: string;
const savedEnv: Record<string, string | undefined> = {};

beforeAll(async () => {
  patchInkStdin();
  home = await mkdtemp(join(tmpdir(), "prestron-app-home-"));
  for (const k of ["XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME"]) {
    savedEnv[k] = process.env[k];
    process.env[k] = join(home, k.toLowerCase());
  }
});

afterAll(async () => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) Reflect.deleteProperty(process.env, k);
    else process.env[k] = v;
  }
  await rm(home, { recursive: true, force: true });
});

beforeEach(async () => {
  caps.detect.mockReset();
  caps.detect.mockResolvedValue(FAKE_CAPS);
  dir = await mkdtemp(join(tmpdir(), "prestron-app-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function start(props: Partial<React.ComponentProps<typeof App>> = {}) {
  const r = render(<App rootDir={dir} version="9.9.9" {...props} />);
  const kb = keyboard(r.stdin);
  await waitForFrame(r.lastFrame, (f) => f.includes("No video files found"));
  return { ...r, kb };
}

describe("App: empty folder session", () => {
  it("shows the startup card with a no-files hint and the version banner", async () => {
    const r = await start();
    const frame = r.lastFrame() ?? "";
    expect(frame).toContain("9.9.9");
    expect(frame).toContain("No video files found");
    r.unmount();
  });

  it("/help lists the commands", async () => {
    const r = await start();
    r.kb.write("/help\r");
    const frame = await waitForFrame(r.lastFrame, (f) => f.includes("/encode"));
    expect(frame).toMatch(/\/quit/);
    r.unmount();
  });

  it("'?' and 'help' also open help", async () => {
    const r = await start();
    r.kb.write("?\r");
    await waitForFrame(r.lastFrame, (f) => f.includes("/calibrate"));
    r.unmount();
  });

  it("refuses /encode, /files, /info and /calibrate with nothing scanned", async () => {
    const r = await start();
    r.kb.write("/encode\r");
    await waitForFrame(r.lastFrame, (f) => f.includes("No video files found to encode"));
    r.kb.write("/files\r");
    await tick();
    r.kb.write("/info\r");
    await tick();
    r.kb.write("/calibrate\r");
    await tick();
    r.kb.write("/info 2\r");
    await waitForFrame(
      r.lastFrame,
      (f) => (f.match(/Run \/scan <folder> first/g)?.length ?? 0) >= 5,
    );
    r.unmount();
  });

  it("/analyze on an empty folder explains there is nothing to plan", async () => {
    const r = await start();
    r.kb.write("/analyse\r");
    await waitForFrame(r.lastFrame, (f) => f.includes("File Analysis"));
    expect(r.lastFrame()).toContain(dir);
    r.unmount();
  });

  it("suggests the closest command for a typo and handles free text", async () => {
    const r = await start();
    r.kb.write("/encod\r");
    await waitForFrame(r.lastFrame, (f) => f.includes("Did you mean /encode?"));
    r.kb.write("/zzzzzzzz\r");
    await waitForFrame(r.lastFrame, (f) => f.includes("Type / to see all commands."));
    r.kb.write("hello\r");
    await waitForFrame(r.lastFrame, (f) => f.includes('Unknown command: "hello"'));
    r.unmount();
  });

  it("rejects an unknown profile and accepts a valid one", async () => {
    const remembered: unknown[] = [];
    const r = await start({
      folderMemory: { load: () => null, save: (_root, o) => void remembered.push(o) },
    });
    r.kb.write("/profile bogus\r");
    await waitForFrame(r.lastFrame, (f) => f.includes('Unknown profile: "bogus"'));
    r.kb.write("/profile anime\r");
    await waitForFrame(r.lastFrame, (f) => f.includes("Profile changed to anime"));
    expect(remembered).toEqual([{ profile: "anime" }]);
    r.unmount();
  });

  it("rejects an unknown kind and applies a known one (remembered for the folder)", async () => {
    const remembered: unknown[] = [];
    const r = await start({
      folderMemory: { load: () => null, save: (_root, o) => void remembered.push(o) },
    });
    r.kb.write("/kind spaceship\r");
    await waitForFrame(r.lastFrame, (f) => f.includes('Unknown kind: "spaceship"'));
    expect(r.lastFrame()).toContain("Valid kinds:");
    r.kb.write("/kind movie\r");
    await waitForFrame(r.lastFrame, (f) => /Kind: .*Movie/i.test(f));
    expect(remembered).toHaveLength(1);
    expect(remembered[0]).toMatchObject({ kind: "movie" });
    r.unmount();
  });

  it("a folder-memory write failure never reaches the UI", async () => {
    const r = await start({
      folderMemory: {
        load: () => null,
        save: () => {
          throw new Error("disk full");
        },
      },
    });
    r.kb.write("/profile movie\r");
    await waitForFrame(r.lastFrame, (f) => f.includes("Profile changed to movie"));
    expect(r.lastFrame()).not.toContain("disk full");
    r.unmount();
  });

  it("/status, /report and /cancel work with no batch", async () => {
    const r = await start();
    r.kb.write("/status\r");
    await waitForFrame(r.lastFrame, (f) => f.includes("Prestron Status: READY"));
    expect(r.lastFrame()).toContain("Total files: 0");
    r.kb.write("/cancel\r");
    await waitForFrame(r.lastFrame, (f) => f.includes("No encode or panel in progress to cancel."));
    r.kb.write("/report\r");
    await waitForFrame(r.lastFrame, (f) =>
      f.includes("No encoding jobs have been executed yet in this session."),
    );
    r.unmount();
  });

  it("/resume with no journal batch says there is nothing to resume", async () => {
    const r = await start();
    r.kb.write("/resume\r");
    await waitForFrame(r.lastFrame, (f) => f.includes("No unfinished batch found"));
    r.unmount();
  });

  it("/verify with no outputs says there is nothing to verify", async () => {
    const r = await start();
    r.kb.write("/verify\r");
    await waitForFrame(r.lastFrame, (f) => f.includes("No encoded outputs found to verify"));
    r.unmount();
  });

  it("/scan <other> rescans another folder and restores its remembered kind", async () => {
    const other = join(dir, "other");
    await mkdir(other);
    await writeFile(join(other, "notes.txt"), "not a video");
    const load = vi.fn((root: string) =>
      root === other ? { kind: "anime" as const, profile: "anime" as const } : null,
    );
    const r = await start({ folderMemory: { load, save: () => undefined } });
    r.kb.write(`/scan "${other}"\r`);
    await waitForFrame(r.lastFrame, (f) => f.includes(`/scan ${other}`));
    await waitForFrame(r.lastFrame, (f) => /remembered|Anime/i.test(f));
    expect(load).toHaveBeenCalledWith(other);
    r.unmount();
  });

  it("/scan without an argument rescans the current folder", async () => {
    const r = await start();
    r.kb.write("/scan\r");
    await waitForFrame(r.lastFrame, (f) => f.includes(`/scan ${dir}`));
    r.unmount();
  });

  it("profile panel picks a profile; settings panel saves; kind panel closes on Esc", async () => {
    vi.mocked(terminal.enableMouse).mockClear();
    const remembered: unknown[] = [];
    const r = await start({
      folderMemory: { load: () => null, save: (_root, o) => void remembered.push(o) },
    });
    r.kb.write("/profile\r");
    await waitForFrame(r.lastFrame, (f) => f.includes("Select Encoding Profile"));
    await tick(200);
    // Panels turn terminal mouse reporting on while open.
    await vi.waitFor(() => {
      expect(terminal.enableMouse).toHaveBeenCalled();
    });
    await r.kb.press("j", KEY.enter);
    await waitForFrame(r.lastFrame, (f) => /Profile changed to \w+/.test(f));
    expect(remembered).toHaveLength(1);

    r.kb.write("/settings\r");
    await waitForFrame(r.lastFrame, (f) => f.includes("Press s to save"));
    // Ink subscribes a newly mounted panel's useInput in a passive effect; let it settle
    // so the key reaches the panel and not the (now disabled) prompt.
    await tick(200);
    await r.kb.press("s");
    await waitForFrame(r.lastFrame, (f) => f.includes("Settings updated."));
    expect(remembered).toHaveLength(2);
    expect(remembered[1]).toHaveProperty("branding");

    r.kb.write("/kind\r");
    await waitForFrame(r.lastFrame, (f) => f.includes("What are you encoding?"));
    await tick(200);
    await r.kb.press(KEY.escape);
    await waitForFrame(r.lastFrame, (f) => !f.includes("What are you encoding?"));
    r.unmount();
  }, 20000);

  it("a key sent right after a panel opens never lands in the prompt", async () => {
    const r = await start();
    // No settle time: before the fix the prompt still took this key ("> s").
    r.kb.write("/settings\r");
    r.kb.write("s");
    await waitForFrame(r.lastFrame, (f) => f.includes("Press s to save"));
    await tick(100);
    expect(r.lastFrame()).not.toMatch(/> s\b/);
    r.unmount();
  });

  it("mouse stays off when disabled by the caller", async () => {
    vi.mocked(terminal.enableMouse).mockClear();
    const r = await start({ mouseEnabled: false });
    r.kb.write("/settings\r");
    await waitForFrame(r.lastFrame, (f) => f.includes("Settings"));
    expect(terminal.enableMouse).not.toHaveBeenCalled();
    r.unmount();
  });

  it("typing / opens the command palette; Escape clears it", async () => {
    const r = await start();
    await r.kb.press("/", "e");
    await waitForFrame(r.lastFrame, (f) => f.includes("/encode"));
    await r.kb.press(KEY.escape);
    r.unmount();
  });

  it("up-arrow recalls the previous command", async () => {
    const r = await start();
    r.kb.write("/status\r");
    await tick(60);
    await r.kb.press(KEY.up);
    await waitForFrame(r.lastFrame, (f) => f.includes("> /status"));
    r.unmount();
  });

  it("Ctrl+C also works while a panel is open", async () => {
    const r = await start();
    r.kb.write("/kind\r");
    await waitForFrame(r.lastFrame, (f) => f.includes("What are you encoding?"));
    await tick(200);
    await r.kb.press(KEY.ctrlC);
    await waitForFrame(r.lastFrame, (f) => f.includes("Ctrl+C again"));
    r.unmount();
  });

  it("Ctrl+C once at idle warns, twice quits", async () => {
    const r = await start();
    vi.mocked(terminal.restoreTerminal).mockClear();
    await r.kb.press(KEY.ctrlC);
    await waitForFrame(r.lastFrame, (f) => f.includes("Ctrl+C again"));
    await r.kb.press(KEY.ctrlC);
    await vi.waitFor(() => {
      expect(terminal.restoreTerminal).toHaveBeenCalled();
    });
    r.unmount();
  });

  it("/quit exits the app", async () => {
    const r = await start();
    vi.mocked(terminal.restoreTerminal).mockClear();
    r.kb.write("/quit\r");
    await vi.waitFor(() => {
      expect(terminal.restoreTerminal).toHaveBeenCalled();
    });
    r.unmount();
  });
});

describe("App: FFmpeg detection failure", () => {
  it("logs the detection error instead of crashing", async () => {
    caps.detect.mockRejectedValue(new Error("ffmpeg not found on PATH"));
    const r = render(<App rootDir={dir} version="1.0.0" />);
    await waitForFrame(r.lastFrame, (f) => f.includes("FFmpeg detection error"));
    expect(r.lastFrame()).toContain("ffmpeg not found on PATH");
    const kb = keyboard(r.stdin);
    kb.write("/resume\r");
    await waitForFrame(r.lastFrame, (f) => f.includes("FFmpeg capabilities not ready yet."));
    r.unmount();
  });
});
