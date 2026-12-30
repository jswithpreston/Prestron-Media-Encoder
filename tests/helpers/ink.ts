/**
 * Helpers for driving Ink 5 components rendered with ink-testing-library.
 *
 * ink-testing-library 3 ships a Stdin mock that only emits 'data' and lacks
 * ref()/unref(); Ink 5 reads keys via the 'readable' event + read() and calls
 * ref/unref for its raw-mode lifecycle. `patchInkStdin()` adds the missing
 * methods once; `keyboard()` feeds keystrokes the way Ink 5 expects.
 */
import React from "react";
import { render } from "ink-testing-library";

let patched = false;

/** Give the ink-testing-library Stdin mock the ref()/unref() methods Ink 5 calls. */
export function patchInkStdin(): void {
  if (patched) return;
  const temp = render(React.createElement("div"));
  const proto = Object.getPrototypeOf(temp.stdin) as Record<string, unknown>;
  proto["ref"] ??= () => undefined;
  proto["unref"] ??= () => undefined;
  temp.unmount();
  patched = true;
}

export interface Keyboard {
  /** Send one chunk (a key, an escape sequence, or text such as "/help\r"). */
  write: (data: string) => void;
  /** Send each chunk in order, letting Ink re-render between them. */
  press: (...chunks: string[]) => Promise<void>;
}

export const KEY = {
  enter: "\r",
  escape: "\x1b",
  up: "\x1b[A",
  down: "\x1b[B",
  right: "\x1b[C",
  left: "\x1b[D",
  space: " ",
  tab: "\t",
  backspace: "\x7f",
  ctrlC: "\x03",
} as const;

export const tick = (ms = 30): Promise<void> =>
  new Promise((r) => {
    setTimeout(r, ms);
  });

/**
 * Wire a rendered component's stdin so writes reach Ink 5's useInput.
 *
 * `delayMs` is the pause after each `press()` chunk. A panel that mounts in
 * response to a key subscribes its useInput in a passive effect, so whole-app
 * tests that open and close panels between keys need a longer pause.
 */
export function keyboard(stdin: unknown, delayMs = 30): Keyboard {
  const s = stdin as { read?: () => string | null; emit: (e: string) => void };
  let buf: string | null = null;
  s.read = () => {
    const d = buf;
    buf = null;
    return d;
  };
  const write = (d: string): void => {
    buf = d;
    s.emit("readable");
  };
  return {
    write,
    press: async (...chunks: string[]) => {
      for (const c of chunks) {
        write(c);
        await tick(delayMs);
      }
    },
  };
}

/** Poll `lastFrame()` until `predicate` holds (or fail with the last frame). */
export async function waitForFrame(
  lastFrame: () => string | undefined,
  predicate: (frame: string) => boolean,
  timeoutMs = 5000,
): Promise<string> {
  const start = Date.now();
  for (;;) {
    const frame = lastFrame() ?? "";
    if (predicate(frame)) return frame;
    if (Date.now() - start > timeoutMs) {
      throw new Error(`waitForFrame timed out. Last frame:\n${frame}`);
    }
    await tick(20);
  }
}
