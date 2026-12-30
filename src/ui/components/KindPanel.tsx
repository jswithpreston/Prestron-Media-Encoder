/**
 * KindPanel — first-step media-kind picker.
 *
 * Lists the media kinds with the auto-suggested one pre-highlighted (plus the
 * reason it was suggested). The highlighted kind's options can be toggled with
 * the number keys (options in one group replace each other); Enter applies the
 * kind and its options to the settings. Every option changes the plan.
 *
 * Keys: up/down (or k/j) move, 1-9 toggle an option, Enter confirm, Esc cancel.
 */

import React, { useState, useCallback } from "react";
import { Box, Text, useInput } from "ink";
import { useMouse, type MouseEvent } from "../hooks/useMouse.js";
import {
  getKindPreset,
  kindSettings,
  resolveOptionIds,
  type KindCandidate,
  type KindSettings,
  type MediaKind,
} from "../../cli/kinds.js";

export interface KindChoice extends KindSettings {
  kind: MediaKind;
  /** Option ids toggled on (preset order). */
  options: string[];
}

/**
 * Pure: settings for `kind` with the toggled options applied (CRF / preset shown in the
 * settings screen; the other effects are applied at plan time from `options`).
 */
export function resolveKindChoice(kind: MediaKind, toggled: readonly string[]): KindChoice {
  const base = kindSettings(kind);
  const { effect, ids } = resolveOptionIds(kind, toggled);
  return {
    ...base,
    crf: effect.crf ?? base.crf,
    preset: effect.preset ?? base.preset,
    kind,
    options: ids,
  };
}

export interface KindPanelProps {
  /** Ranked best-first; the first entry is pre-highlighted. */
  candidates: readonly KindCandidate[];
  onConfirm: (choice: KindChoice) => void;
  onCancel: () => void;
  mouseEnabled?: boolean;
  /** Options already chosen per kind (e.g. remembered for this folder), shown as ticked. */
  initialToggled?: Partial<Record<MediaKind, readonly string[]>> | undefined;
}

export interface KindPanelState {
  cursor: number;
  /** Toggled option ids per kind. */
  toggled: Partial<Record<MediaKind, string[]>>;
}

export interface KindKey {
  upArrow?: boolean;
  downArrow?: boolean;
  return?: boolean;
  escape?: boolean;
}

/** Pure: toggle option `id` of `kind`; turning one on turns off the others in its group. */
export function toggleKindOption(kind: MediaKind, have: readonly string[], id: string): string[] {
  const opts = getKindPreset(kind).options;
  const opt = opts.find((o) => o.id === id);
  if (!opt) return [...have];
  if (have.includes(id)) return have.filter((x) => x !== id);
  const sameGroup = new Set(
    opt.group === undefined ? [] : opts.filter((o) => o.group === opt.group).map((o) => o.id),
  );
  return [...have.filter((x) => !sameGroup.has(x)), id];
}

/** Pure key handler (the Ink stdin mock cannot drive useInput in tests). */
export function reduceKindKey(
  state: KindPanelState,
  input: string,
  key: KindKey,
  candidates: readonly KindCandidate[],
): { state: KindPanelState; action: "confirm" | "cancel" | null } {
  const current = candidates[state.cursor];
  if (key.escape) return { state, action: "cancel" };
  if (key.return) return { state, action: "confirm" };
  if (key.upArrow || input === "k") {
    return { state: { ...state, cursor: Math.max(0, state.cursor - 1) }, action: null };
  }
  if (key.downArrow || input === "j") {
    const cursor = Math.min(candidates.length - 1, state.cursor + 1);
    return { state: { ...state, cursor }, action: null };
  }
  if (/^[1-9]$/.test(input) && current) {
    const opt = getKindPreset(current.kind).options[Number(input) - 1];
    if (opt) {
      const next = toggleKindOption(current.kind, state.toggled[current.kind] ?? [], opt.id);
      return {
        state: { ...state, toggled: { ...state.toggled, [current.kind]: next } },
        action: null,
      };
    }
  }
  return { state, action: null };
}

/** Pure: initial panel state from remembered options. */
export function initialKindPanelState(
  initialToggled: KindPanelProps["initialToggled"],
): KindPanelState {
  const toggled: KindPanelState["toggled"] = {};
  for (const [k, ids] of Object.entries(initialToggled ?? {})) {
    if (ids.length > 0) toggled[k as MediaKind] = [...ids];
  }
  return { cursor: 0, toggled };
}

export function KindPanel({
  candidates,
  onConfirm,
  onCancel,
  mouseEnabled = false,
  initialToggled,
}: KindPanelProps): React.ReactElement {
  const [st, setSt] = useState<KindPanelState>(() => initialKindPanelState(initialToggled));
  const items = candidates;
  const current = items[st.cursor];
  const preset = current ? getKindPreset(current.kind) : undefined;
  const currentToggles = current ? (st.toggled[current.kind] ?? []) : [];

  const confirm = useCallback(() => {
    if (current) onConfirm(resolveKindChoice(current.kind, st.toggled[current.kind] ?? []));
  }, [current, st.toggled, onConfirm]);

  useInput((input, key) => {
    const r = reduceKindKey(st, input, key, items);
    setSt(r.state);
    if (r.action === "confirm") confirm();
    else if (r.action === "cancel") onCancel();
  });

  const handleMouse = useCallback(
    (evt: MouseEvent) => {
      if (evt.button === "wheelUp") setSt((s) => ({ ...s, cursor: Math.max(0, s.cursor - 1) }));
      else if (evt.button === "wheelDown")
        setSt((s) => ({ ...s, cursor: Math.min(items.length - 1, s.cursor + 1) }));
      else if (evt.type === "press" && evt.button === "left") confirm();
    },
    [items.length, confirm],
  );
  useMouse(handleMouse, !mouseEnabled);

  const top = items[0];
  const cursor = st.cursor;

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor="cyan"
      paddingX={1}
      marginBottom={1}
    >
      <Box marginBottom={1}>
        <Text bold color="cyan">
          What are you encoding?
        </Text>
        <Text dimColor> (↑/↓ choose, 1-9 toggle options, Enter apply, Esc skip)</Text>
      </Box>

      {top && (
        <Box marginBottom={1}>
          <Text>
            Suggested:{" "}
            <Text bold color="green">
              {getKindPreset(top.kind).label}
            </Text>
            <Text dimColor> — {top.reason}</Text>
          </Text>
        </Box>
      )}

      {items.map((c, i) => {
        const p = getKindPreset(c.kind);
        const isCursor = i === cursor;
        return (
          <Box key={c.kind}>
            <Box flexShrink={0}>
              <Text bold color={isCursor ? "cyan" : "gray"}>
                {isCursor ? "▶ " : "  "}
              </Text>
              <Text bold {...(i === 0 ? { color: "green" as const } : {})}>
                {p.label.padEnd(14)}
              </Text>
              {i === 0 && <Text color="green">(suggested) </Text>}
            </Box>
            <Box flexShrink={1}>
              <Text dimColor wrap="truncate-end">
                {p.description}
              </Text>
            </Box>
          </Box>
        );
      })}

      {preset && (preset.options.length > 0 || preset.notes.length > 0) && (
        <Box flexDirection="column" marginTop={1}>
          <Text bold>Options for {preset.label}:</Text>
          {preset.notes.map((n) => (
            <Text key={n} dimColor>
              {`  · ${n}`}
            </Text>
          ))}
          {preset.options.slice(0, 9).map((o, i) => (
            <Text
              key={o.id}
              {...(currentToggles.includes(o.id) ? { color: "green" as const } : {})}
            >
              {`  [${currentToggles.includes(o.id) ? "x" : " "}] ${String(i + 1)}. ${o.label}`}
              <Text dimColor>{`  (--option ${o.id})`}</Text>
            </Text>
          ))}
        </Box>
      )}
    </Box>
  );
}
