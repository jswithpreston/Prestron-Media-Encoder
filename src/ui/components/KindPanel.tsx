/**
 * KindPanel — first-step media-kind picker.
 *
 * Lists the media kinds with the auto-suggested one pre-highlighted (plus the
 * reason it was suggested). The highlighted kind's preset suggestions can be
 * toggled with the number keys; Enter applies the preset to the settings.
 *
 * Keys: up/down (or k/j) move, 1-9 toggle a suggestion, Enter confirm, Esc cancel.
 */

import React, { useState, useCallback } from "react";
import { Box, Text, useInput } from "ink";
import { useMouse, type MouseEvent } from "../hooks/useMouse.js";
import {
  getKindPreset,
  kindSettings,
  suggestionCrf,
  type KindCandidate,
  type KindSettings,
  type MediaKind,
} from "../../cli/kinds.js";

export interface KindChoice extends KindSettings {
  kind: MediaKind;
  /** Suggestion tips the user toggled on. */
  suggestions: string[];
}

/** Pure: preset settings for `kind` with toggled suggestions applied (last CRF tip wins). */
export function resolveKindChoice(kind: MediaKind, toggled: readonly number[]): KindChoice {
  const preset = getKindPreset(kind);
  const base = kindSettings(kind);
  const tips = [...toggled]
    .sort((a, b) => a - b)
    .map((i) => preset.suggestions[i])
    .filter((t): t is string => t !== undefined);
  let crf = base.crf;
  for (const t of tips) {
    const c = suggestionCrf(t);
    if (c !== null) crf = c;
  }
  return { ...base, crf, kind, suggestions: tips };
}

export interface KindPanelProps {
  /** Ranked best-first; the first entry is pre-highlighted. */
  candidates: readonly KindCandidate[];
  onConfirm: (choice: KindChoice) => void;
  onCancel: () => void;
  mouseEnabled?: boolean;
}

export interface KindPanelState {
  cursor: number;
  /** Toggled suggestion indices per kind. */
  toggled: Record<string, number[]>;
}

export interface KindKey {
  upArrow?: boolean;
  downArrow?: boolean;
  return?: boolean;
  escape?: boolean;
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
    const idx = Number(input) - 1;
    if (idx < getKindPreset(current.kind).suggestions.length) {
      const have = state.toggled[current.kind] ?? [];
      const next = have.includes(idx) ? have.filter((i) => i !== idx) : [...have, idx];
      return {
        state: { ...state, toggled: { ...state.toggled, [current.kind]: next } },
        action: null,
      };
    }
  }
  return { state, action: null };
}

export function KindPanel({
  candidates,
  onConfirm,
  onCancel,
  mouseEnabled = false,
}: KindPanelProps): React.ReactElement {
  const [st, setSt] = useState<KindPanelState>({ cursor: 0, toggled: {} });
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

      {preset && preset.suggestions.length > 0 && (
        <Box flexDirection="column" marginTop={1}>
          <Text bold>Options for {preset.label}:</Text>
          {preset.suggestions.map((s, i) => (
            <Text key={s}>
              {`  [${currentToggles.includes(i) ? "x" : " "}] ${String(i + 1)}. ${s}`}
            </Text>
          ))}
        </Box>
      )}
    </Box>
  );
}
