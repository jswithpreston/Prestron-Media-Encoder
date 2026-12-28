/**
 * Interactive UI layer — Ink (React for the terminal).
 * No business logic; receives data and callbacks from the core.
 */

import React from "react";
import { render } from "ink";
import { restoreTerminal } from "../platform/terminal.js";
import { App, type AppProps } from "./App.js";

export interface AppHandle {
  /** Unmount and restore the terminal. Safe to call more than once. */
  cleanup: () => void;
  waitUntilExit: () => Promise<unknown>;
}

/**
 * Launch the interactive Ink app.
 *
 * exitOnCtrlC is disabled: the App owns Ctrl-C (two-stage confirm while
 * encoding) so the UI can never vanish while an encode keeps running.
 */
export function launchApp(props: AppProps): AppHandle {
  const { unmount, waitUntilExit } = render(React.createElement(App, props), {
    exitOnCtrlC: false,
  });
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    unmount();
    restoreTerminal();
  };
  return { cleanup, waitUntilExit };
}

/** Back-compat wrapper: returns the cleanup function. */
export function renderApp(props: AppProps): () => void {
  return launchApp(props).cleanup;
}

export { App };
export type { AppProps };
