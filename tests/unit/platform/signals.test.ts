import { describe, it, expect, beforeEach, vi } from "vitest";
import { registerCleanup, runCleanup, _resetForTesting } from "../../../src/platform/signals.js";

describe("signals — registerCleanup / runCleanup", () => {
  beforeEach(() => {
    _resetForTesting();
  });

  it("calls a registered cleanup function", async () => {
    const fn = vi.fn().mockResolvedValue(undefined);
    registerCleanup(fn);
    await runCleanup();
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("calls multiple cleanup functions", async () => {
    const fn1 = vi.fn().mockResolvedValue(undefined);
    const fn2 = vi.fn().mockResolvedValue(undefined);
    registerCleanup(fn1);
    registerCleanup(fn2);
    await runCleanup();
    expect(fn1).toHaveBeenCalledTimes(1);
    expect(fn2).toHaveBeenCalledTimes(1);
  });

  it("calls cleanup functions in LIFO order", async () => {
    const order: number[] = [];
    registerCleanup(() => {
      order.push(1);
    });
    registerCleanup(() => {
      order.push(2);
    });
    registerCleanup(() => {
      order.push(3);
    });
    await runCleanup();
    expect(order).toEqual([3, 2, 1]);
  });

  it("is idempotent — calling runCleanup twice only invokes callbacks once", async () => {
    const fn = vi.fn().mockResolvedValue(undefined);
    registerCleanup(fn);
    await runCleanup();
    await runCleanup();
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("continues cleanup even if one callback throws", async () => {
    const fn1 = vi.fn().mockRejectedValue(new Error("boom"));
    const fn2 = vi.fn().mockResolvedValue(undefined);
    // fn2 registered first → called last (LIFO: fn2 at index 0, fn1 at index 1)
    registerCleanup(fn2);
    registerCleanup(fn1);
    await runCleanup();
    // Both should have been called despite fn1 throwing
    expect(fn1).toHaveBeenCalledTimes(1);
    expect(fn2).toHaveBeenCalledTimes(1);
  });

  it("works with sync cleanup functions", async () => {
    let called = false;
    registerCleanup(() => {
      called = true;
    });
    await runCleanup();
    expect(called).toBe(true);
  });

  it("does nothing when no cleanup functions are registered", async () => {
    // Should not throw
    await expect(runCleanup()).resolves.toBeUndefined();
  });
});

import {
  handleSignal,
  setResumeHint,
  _setIoForTesting,
  EXIT_SIGINT,
  EXIT_SIGTERM,
  EXIT_SIGHUP,
} from "../../../src/platform/signals.js";

describe("signals — exit codes and force quit", () => {
  const exits: number[] = [];
  const writes: string[] = [];

  beforeEach(() => {
    _resetForTesting();
    exits.length = 0;
    writes.length = 0;
    _setIoForTesting({
      exit: (c) => {
        exits.push(c);
      },
      write: (m) => {
        writes.push(m);
      },
    });
  });

  it("uses 130 / 143 / 129 for SIGINT / SIGTERM / SIGHUP", () => {
    expect([EXIT_SIGINT, EXIT_SIGTERM, EXIT_SIGHUP]).toEqual([130, 143, 129]);
  });

  it("awaits async cleanup before exiting with the signal code", async () => {
    const order: string[] = [];
    registerCleanup(async () => {
      await new Promise((r) => setTimeout(r, 20));
      order.push("cleanup-done");
    });
    await handleSignal("SIGTERM", EXIT_SIGTERM);
    order.push(`exit-${String(exits[0])}`);
    expect(order).toEqual(["cleanup-done", "exit-143"]);
  });

  it("prints a resume hint on the first signal", async () => {
    setResumeHint("/media/shows");
    await handleSignal("SIGINT", EXIT_SIGINT);
    expect(writes.join("")).toContain("prestron resume /media/shows");
    expect(exits).toEqual([130]);
  });

  it("second signal forces an immediate exit while cleanup is still running", async () => {
    let release: () => void = () => undefined;
    registerCleanup(
      () =>
        new Promise<void>((res) => {
          release = res;
        }),
    );
    const first = handleSignal("SIGINT", EXIT_SIGINT);
    expect(exits).toEqual([]); // still waiting for cleanup
    await handleSignal("SIGINT", EXIT_SIGINT); // second Ctrl-C
    expect(exits).toEqual([130]); // forced
    expect(writes.join("")).toContain("forcing exit");
    release();
    await first;
  });

  it("gives up on a hung cleanup callback after the timeout", async () => {
    registerCleanup(() => new Promise<void>(() => undefined));
    const ran: string[] = [];
    registerCleanup(() => {
      ran.push("later-registered-runs-first");
    });
    await runCleanup(30);
    expect(ran).toEqual(["later-registered-runs-first"]);
  });
});
