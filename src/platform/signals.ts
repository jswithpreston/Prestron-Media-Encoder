/**
 * Signal handling and clean shutdown.
 *
 * Provides a registry of (possibly async) cleanup callbacks that run on every
 * exit path: SIGINT, SIGTERM, SIGHUP, uncaughtException, unhandledRejection.
 *
 * Exit codes follow the shell convention 128 + signal number:
 *   SIGINT 130, SIGTERM 143, SIGHUP 129.
 *
 * The first signal starts a graceful cleanup (awaited, with a timeout). A
 * second signal forces an immediate exit.
 */

export type CleanupFn = () => Promise<void> | void;

export const EXIT_SIGINT = 130;
export const EXIT_SIGTERM = 143;
export const EXIT_SIGHUP = 129;

/** Maximum time cleanup callbacks may take before we give up and exit. */
export const CLEANUP_TIMEOUT_MS = 15_000;

const cleanupFns: CleanupFn[] = [];
let cleanupPromise: Promise<void> | null = null;
let handlersRegistered = false;
let signalCount = 0;
let resumeHintPath: string | null = null;
let exitFn: (code: number) => void = (code) => {
  process.exit(code);
};
let hintWriter: (msg: string) => void = (msg) => {
  process.stderr.write(msg);
};

/**
 * Register a cleanup callback to be called on any exit path.
 * Callbacks are called in LIFO order (last registered, first called).
 */
export function registerCleanup(fn: CleanupFn): void {
  cleanupFns.push(fn);
}

/** Unregister a previously registered cleanup callback. */
export function unregisterCleanup(fn: CleanupFn): void {
  const idx = cleanupFns.indexOf(fn);
  if (idx !== -1) {
    cleanupFns.splice(idx, 1);
  }
}

/** Set the folder shown in the "resume with" hint printed on the first signal. */
export function setResumeHint(path: string | null): void {
  resumeHintPath = path;
}

async function withTimeout(p: Promise<void> | void, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<void>((res) => {
    timer = setTimeout(res, ms);
    timer.unref();
  });
  try {
    await Promise.race([Promise.resolve(p), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Run all registered cleanup callbacks (LIFO, each awaited, bounded by a
 * timeout). Idempotent — concurrent and repeated calls share one run.
 */
export function runCleanup(timeoutMs: number = CLEANUP_TIMEOUT_MS): Promise<void> {
  if (cleanupPromise) return cleanupPromise;
  cleanupPromise = (async () => {
    for (let i = cleanupFns.length - 1; i >= 0; i--) {
      try {
        await withTimeout(cleanupFns[i]?.(), timeoutMs);
      } catch {
        // Swallow errors in cleanup — remaining callbacks must still run.
      }
    }
  })();
  return cleanupPromise;
}

/**
 * Handle a termination signal. First call: print resume hint, run cleanup,
 * exit with `code`. Second call: exit immediately.
 */
export function handleSignal(name: string, code: number): Promise<void> {
  signalCount++;
  if (signalCount > 1) {
    hintWriter(`\n[prestron] ${name} received again — forcing exit.\n`);
    exitFn(code);
    return Promise.resolve();
  }
  if (resumeHintPath) {
    hintWriter(
      `\n[prestron] ${name} received — stopping safely. Resume with: prestron resume ${resumeHintPath}\n`,
    );
  } else {
    hintWriter(`\n[prestron] ${name} received — stopping safely.\n`);
  }
  return runCleanup().then(() => {
    exitFn(code);
  });
}

/**
 * Register global signal/error handlers. Safe to call multiple times.
 */
export function registerSignalHandlers(): void {
  if (handlersRegistered) {
    return;
  }
  handlersRegistered = true;

  process.on("SIGINT", () => {
    void handleSignal("SIGINT", EXIT_SIGINT);
  });
  process.on("SIGTERM", () => {
    void handleSignal("SIGTERM", EXIT_SIGTERM);
  });
  process.on("SIGHUP", () => {
    void handleSignal("SIGHUP", EXIT_SIGHUP);
  });

  process.on("uncaughtException", (err: Error) => {
    console.error("\n[prestron] Uncaught exception:", err.message);
    void runCleanup().then(() => {
      exitFn(1);
    });
  });

  process.on("unhandledRejection", (reason: unknown) => {
    const msg = reason instanceof Error ? reason.message : String(reason);
    console.error("\n[prestron] Unhandled rejection:", msg);
    void runCleanup().then(() => {
      exitFn(1);
    });
  });
}

/**
 * Test hooks: replace process.exit and the hint writer.
 * @internal
 */
export function _setIoForTesting(io: {
  exit?: (code: number) => void;
  write?: (msg: string) => void;
}): void {
  if (io.exit) exitFn = io.exit;
  if (io.write) hintWriter = io.write;
}

/**
 * Reset state — used in tests only.
 * @internal
 */
export function _resetForTesting(): void {
  cleanupFns.length = 0;
  cleanupPromise = null;
  signalCount = 0;
  resumeHintPath = null;
  handlersRegistered = false;
  exitFn = (code) => {
    process.exit(code);
  };
  hintWriter = (msg) => {
    process.stderr.write(msg);
  };
}
