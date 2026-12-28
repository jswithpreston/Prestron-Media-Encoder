import { describe, it, expect, vi, beforeAll } from "vitest";
import { render } from "ink-testing-library";
import React from "react";
import { SessionInput } from "../../../src/ui/components/SessionInput.js";

beforeAll(() => {
  const temp = render(React.createElement("div"));
  const proto = Object.getPrototypeOf(temp.stdin) as Record<string, unknown>;
  proto["ref"] ??= () => undefined;
  proto["unref"] ??= () => undefined;
  temp.unmount();
});

const tick = () => new Promise((r) => setTimeout(r, 30));

/** Ink 5 reads keys via stdin 'readable' + read(); the mock only emits 'data'. */
function keyboard(stdin: unknown): { write: (d: string) => void } {
  const s = stdin as { read?: () => string | null; emit: (e: string) => void };
  let buf: string | null = null;
  s.read = () => {
    const d = buf;
    buf = null;
    return d;
  };
  return {
    write: (d: string) => {
      buf = d;
      s.emit("readable");
    },
  };
}

describe("SessionInput bare q", () => {
  it("quits on bare q when idle (onQuit provided)", async () => {
    const onQuit = vi.fn();
    const r = render(React.createElement(SessionInput, { onSubmit: vi.fn(), onQuit }));
    const stdin = keyboard(r.stdin);
    await tick();
    stdin.write("q");
    await tick();
    expect(onQuit).toHaveBeenCalledOnce();
  });

  it("does NOT quit during an encode (onQuit undefined); q is typed instead", async () => {
    const onChange = vi.fn();
    const r = render(
      React.createElement(SessionInput, { onSubmit: vi.fn(), onQuit: undefined, onChange }),
    );
    const stdin = keyboard(r.stdin);
    await tick();
    stdin.write("q");
    await tick();
    expect(onChange).toHaveBeenCalledWith("q");
  });

  it("forwards Ctrl+C to onCtrlC", async () => {
    const onCtrlC = vi.fn();
    const r = render(React.createElement(SessionInput, { onSubmit: vi.fn(), onCtrlC }));
    const stdin = keyboard(r.stdin);
    await tick();
    stdin.write("\x03");
    await tick();
    expect(onCtrlC).toHaveBeenCalledOnce();
  });
});
