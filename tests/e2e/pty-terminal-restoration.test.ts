/**
 * E2E pseudo-terminal tests for terminal restoration.
 *
 * These tests launch the interactive Ink UI inside a real pseudo-terminal
 * (via node-pty), send keystrokes and signals, and assert that the terminal
 * is restored on every exit path:
 *   - cursor visible (`\x1b[?25h`)
 *   - mouse tracking disabled (`\x1b[?1006l`, `\x1b[?1002l`, `\x1b[?1000l`)
 *
 * Runs on the built dist binary so it exercises the real entry point.
 *
 * Note: node-pty's `exit` event does not fire until the master side is
 * closed, so we wait for restoration escape sequences in the output rather
 * than the exit event, then kill the pty to clean up.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtemp, mkdir, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { execa } from "execa";

interface PtyModule {
  spawn: (file: string, args: string[], options: Record<string, unknown>) => any;
}

let pty: PtyModule | null = null;
try {
  // Indirect specifier keeps tsc from resolving the (optional) module.
  const modName = "node-pty";
  const mod = (await import(/* @vite-ignore */ modName)) as { default?: PtyModule } & PtyModule;
  pty = mod.default ?? mod;
} catch {
  // node-pty not available in environments without native compilation tools
}
if (!pty && process.env["PRESTRON_REQUIRE_PTY"] === "1") {
  throw new Error("PRESTRON_REQUIRE_PTY=1 but node-pty could not be loaded");
}

const BIN = `${process.cwd()}/dist/bin/prestron.js`;

interface PtySession {
  pty: any;
  pid: number;
  getOutput: () => string;
}

/** Per-session isolated HOME/XDG dirs so journal/state never leaks between tests or the dev machine. */
async function makeIsolatedEnv(root: string): Promise<Record<string, string>> {
  const home = await mkdtemp(`${root}/home-`);
  return {
    HOME: home,
    XDG_STATE_HOME: `${home}/state`,
    XDG_DATA_HOME: `${home}/data`,
    XDG_CONFIG_HOME: `${home}/config`,
    XDG_CACHE_HOME: `${home}/cache`,
  };
}

function createPtySession(args: string[], extraEnv: Record<string, string> = {}): PtySession {
  const outputChunks: string[] = [];

  if (!pty) throw new Error("node-pty is not available");
  // Ink stops redrawing the live UI when it detects CI (CI env var set), so the
  // child must run as a real interactive terminal session would.
  const childEnv: Record<string, string | undefined> = {
    ...process.env,
    FORCE_COLOR: "1",
    TERM: "xterm-256color",
    ...extraEnv,
  };
  delete childEnv["CI"];
  const ptyProcess = pty.spawn("node", [BIN, ...args], {
    name: "xterm-256color",
    cols: 100,
    rows: 40,
    cwd: process.cwd(),
    env: childEnv as Record<string, string>,
  });

  ptyProcess.on("data", (data: string) => {
    outputChunks.push(data);
  });

  return {
    pty: ptyProcess,
    pid: ptyProcess.pid as number,
    getOutput: () => outputChunks.join(""),
  };
}

function waitForOutput(session: PtySession, needle: string, timeoutMs = 15000): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const check = () => {
      const out = session.getOutput();
      if (out.includes(needle)) {
        resolve();
        return;
      }
      if (Date.now() - start > timeoutMs) {
        reject(
          new Error(
            `Timed out waiting for output: ${needle}\nOutput so far (ANSI stripped, last 1500): ${out
              // eslint-disable-next-line no-control-regex
              .replace(/\x1b\[[0-9;?<]*[a-zA-Z]/g, "")
              .slice(-1500)}\nRaw tail: ${JSON.stringify(out.slice(-200))}`,
          ),
        );
        return;
      }
      setTimeout(check, 50);
    };
    check();
  });
}

function endsWithRestoration(output: string): boolean {
  const hasCursorShow = output.includes("\x1b[?25h");
  const hasMouseDisable =
    output.includes("\x1b[?1006l") &&
    output.includes("\x1b[?1002l") &&
    output.includes("\x1b[?1000l");
  return hasCursorShow && hasMouseDisable;
}

async function sendAndWaitForRestore(
  session: PtySession,
  input: string,
  timeoutMs = 10000,
): Promise<string> {
  session.pty.write(input);
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const check = () => {
      const out = session.getOutput();
      if (endsWithRestoration(out)) {
        resolve(out);
        return;
      }
      if (Date.now() - start > timeoutMs) {
        reject(
          new Error(
            `Timed out waiting for restoration after input: ${JSON.stringify(input)}\nOutput: ${JSON.stringify(out.slice(-200))}`,
          ),
        );
        return;
      }
      setTimeout(check, 50);
    };
    check();
  });
}

async function sleep(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

/** Poll until `fn` returns a truthy value or the timeout elapses (returns the last value). */
async function pollUntil<T>(fn: () => Promise<T>, timeoutMs: number, intervalMs = 100): Promise<T> {
  const start = Date.now();
  let last = await fn();
  while (!last && Date.now() - start < timeoutMs) {
    await sleep(intervalMs);
    last = await fn();
  }
  return last;
}

/** PIDs of ffmpeg processes that are descendants of `rootPid` (ignores unrelated ffmpegs on the host). */
async function ffmpegDescendants(rootPid: number): Promise<number[]> {
  const ps = await execa("ps", ["-eo", "pid=,ppid=,comm="], { reject: false });
  const kids = new Map<number, number[]>();
  const names = new Map<number, string>();
  for (const line of ps.stdout.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*?)\s*$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    const ppid = Number(m[2]);
    names.set(pid, m[3] ?? "");
    kids.set(ppid, [...(kids.get(ppid) ?? []), pid]);
  }
  const found: number[] = [];
  const stack = [rootPid];
  for (let cur = stack.pop(); cur !== undefined; cur = stack.pop()) {
    for (const k of kids.get(cur) ?? []) {
      if (names.get(k) === "ffmpeg") found.push(k);
      stack.push(k);
    }
  }
  return found;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function hasHevcEncoder(): Promise<boolean> {
  const r = await execa("ffmpeg", ["-hide_banner", "-encoders"], { reject: false });
  return /\blibx265\b/.test(r.stdout);
}

const hevcAvailable = await hasHevcEncoder();
if (!hevcAvailable && process.env["PRESTRON_REQUIRE_FFMPEG"] === "1") {
  throw new Error("PRESTRON_REQUIRE_FFMPEG=1 but ffmpeg has no libx265 encoder");
}

describe.skipIf(!pty)("PTY terminal restoration", () => {
  let tmpDir: string;
  let stateRoot: string;

  beforeAll(async () => {
    tmpDir = await mkdtemp(`${tmpdir()}/prestron-pty-test-XXXXXX`);
    await mkdir(`${tmpDir}/Prestron-Encoded`, { recursive: true });
    stateRoot = await mkdtemp(`${tmpdir()}/prestron-pty-state-XXXXXX`);
    // Generate a real ~15s video so an encode stays active long enough to
    // interrupt with SIGHUP mid-encode.
    const genFixture = async (videoArgs: string[]): Promise<void> => {
      await execa("ffmpeg", [
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc=duration=15:size=640x360:rate=30",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=15",
        ...videoArgs,
        "-c:a",
        "aac",
        `${tmpDir}/test.mkv`,
        "-y",
      ]);
    };
    try {
      await genFixture(["-c:v", "libx264", "-crf", "23", "-preset", "ultrafast"]);
    } catch {
      // Hosts without libx264 (e.g. Fedora's ffmpeg-free): any decodable video works.
      await genFixture(["-c:v", "mpeg4", "-q:v", "5"]);
    }
  });

  afterAll(async () => {
    try {
      await rm(tmpDir, { recursive: true, force: true });
      await rm(stateRoot, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  it("restores terminal on 'q' quit (cursor show, mouse disabled)", async () => {
    const session = createPtySession([tmpDir], await makeIsolatedEnv(stateRoot));

    await waitForOutput(session, "Folder:", 45000);

    const output = await sendAndWaitForRestore(session, "q");

    expect(endsWithRestoration(output)).toBe(true);
    session.pty.kill();
  }, 30000);

  it("restores terminal on SIGHUP signal (terminal window closed)", async () => {
    const session = createPtySession([tmpDir], await makeIsolatedEnv(stateRoot));

    await waitForOutput(session, "Folder:", 45000);

    session.pty.kill("SIGHUP");

    const output = await new Promise<string>((resolve, reject) => {
      const start = Date.now();
      const check = () => {
        const out = session.getOutput();
        if (endsWithRestoration(out)) {
          resolve(out);
          return;
        }
        if (Date.now() - start > 10000) {
          reject(
            new Error(
              `Timed out waiting for restoration after SIGHUP\nOutput: ${JSON.stringify(out.slice(-200))}`,
            ),
          );
          return;
        }
        setTimeout(check, 50);
      };
      check();
    });

    expect(endsWithRestoration(output)).toBe(true);
    session.pty.kill();
  }, 30000);

  it("restores terminal on SIGINT signal (Ctrl+C)", async () => {
    const session = createPtySession([tmpDir], await makeIsolatedEnv(stateRoot));

    await waitForOutput(session, "Folder:", 45000);

    session.pty.kill("SIGINT");

    const output = await new Promise<string>((resolve, reject) => {
      const start = Date.now();
      const check = () => {
        const out = session.getOutput();
        if (endsWithRestoration(out)) {
          resolve(out);
          return;
        }
        if (Date.now() - start > 10000) {
          reject(
            new Error(
              `Timed out waiting for restoration after SIGINT\nOutput: ${JSON.stringify(out.slice(-200))}`,
            ),
          );
          return;
        }
        setTimeout(check, 50);
      };
      check();
    });

    expect(endsWithRestoration(output)).toBe(true);
    session.pty.kill();
  }, 30000);

  it("keeps mouse off at the prompt and enables it only inside an interactive panel", async () => {
    const session = createPtySession([tmpDir], await makeIsolatedEnv(stateRoot));

    await waitForOutput(session, "Folder:", 45000);

    // At idle prompt, mouse reporting must NOT be enabled
    expect(session.getOutput().includes("\x1b[?1006h")).toBe(false);

    // Open profile panel via slash command
    session.pty.write("/profile\r");
    await waitForOutput(session, "Select Encoding Profile", 10000);

    // Mouse tracking should now be enabled
    expect(session.getOutput().includes("\x1b[?1006h")).toBe(true);

    // Close panel with Escape
    const mark = session.getOutput().length;
    session.pty.write("\x1b");

    // Mouse tracking should be disabled after closing panel (wait, don't sleep).
    const disabled = await pollUntil(
      () => Promise.resolve(session.getOutput().slice(mark).includes("\x1b[?1006l")),
      10000,
      50,
    );
    expect(disabled).toBe(true);

    const output = await sendAndWaitForRestore(session, "q");
    expect(endsWithRestoration(output)).toBe(true);
    session.pty.kill();
  }, 30000);

  it("accepts mouse SGR sequences and disables mouse tracking on exit", async () => {
    const session = createPtySession([tmpDir], await makeIsolatedEnv(stateRoot));

    await waitForOutput(session, "Folder:", 45000);

    // Open a panel to enable mouse tracking
    session.pty.write("/profile\r");
    await waitForOutput(session, "Select Encoding Profile", 10000);

    // Send an SGR mouse press event (left button at col 10, row 5).
    session.pty.write("\x1b[<37;10;5M");

    // Brief delay so the mouse sequence is processed before 'q'
    await new Promise((r) => setTimeout(r, 200));

    // Esc closes the panel; `q` then quits at the idle prompt. A real keyboard
    // delivers them separately (a single "\x1bq" chunk would read as Alt+q).
    session.pty.write("\x1b");
    await new Promise((r) => setTimeout(r, 300));
    const output = await sendAndWaitForRestore(session, "q");

    const mouseDisableIdx = output.lastIndexOf("\x1b[?1006l");
    expect(mouseDisableIdx).toBeGreaterThan(-1);
    expect(endsWithRestoration(output)).toBe(true);
    session.pty.kill();
  }, 30000);

  it.skipIf(!hevcAvailable)(
    "SIGHUP during an active encode kills ffmpeg and removes the .part file",
    async () => {
      const session = createPtySession(
        ["encode", tmpDir, "--yes"],
        await makeIsolatedEnv(stateRoot),
      );
      const outDir = `${tmpDir}/Prestron-Encoded`;
      const listParts = async () => (await readdir(outDir)).filter((f) => f.endsWith(".part"));

      // Evidence the encode really started: ffmpeg is writing a .part file.
      const started = await pollUntil(async () => (await listParts()).length > 0, 30000);
      if (!started) {
        throw new Error(
          `Encode never produced a .part file. Output tail: ${JSON.stringify(session.getOutput().slice(-500))}`,
        );
      }

      // ffmpeg descendants of THIS session only (other ffmpegs on the host are ignored).
      const ffmpegPids = await pollUntil(async () => {
        const p = await ffmpegDescendants(session.pid);
        return p.length > 0 ? p : null;
      }, 10000);
      if (!ffmpegPids) throw new Error("no ffmpeg child process found under the PTY session");
      const pids: number[] = ffmpegPids;

      // Simulate the terminal window being closed (SIGHUP).
      session.pty.kill("SIGHUP");

      // Cleanup (SIGTERM ffmpeg, unlink .part) must complete.
      const ffmpegGone = await pollUntil(
        () => Promise.resolve(pids.every((p) => !isAlive(p))),
        15000,
      );
      expect(ffmpegGone).toBe(true);

      const partsGone = await pollUntil(async () => (await listParts()).length === 0, 15000);
      expect(partsGone).toBe(true);

      session.pty.kill();
    },
    90000,
  );
});
