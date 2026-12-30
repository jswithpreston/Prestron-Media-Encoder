/**
 * Starting settings for a TUI session on a folder, and what to remember when
 * the user picks a kind. Pure, so the precedence is unit-testable without Ink.
 *
 * Precedence: folder memory > config [defaults] > built-in defaults. The
 * config's per-kind values and the kind preset are filled in at plan time
 * (src/cli/kinds.ts applyKindToOptions), below everything chosen here.
 */

import { PRESETS, type Preset, type ProfileName } from "../core/policy/profiles.js";
import type { MediaKind } from "../core/media/kind.js";
import { getActiveConfig, type AudioChoice, type PrestronConfig } from "../cli/config.js";
import { kindSettings } from "../cli/kinds.js";
import type { RememberedOptions } from "../cli/folderMemory.js";

export interface SessionDefaults {
  kind: MediaKind | null;
  kindSource: "memory" | "config" | null;
  profile: ProfileName;
  audio: AudioChoice | null;
  crf: number | null;
  preset: Preset | "auto";
  branding: boolean;
}

function asPreset(p: string | null | undefined): Preset | "auto" {
  return p && (PRESETS as readonly string[]).includes(p) ? (p as Preset) : "auto";
}

export function sessionDefaults(
  remembered: RememberedOptions | null,
  cfg: PrestronConfig = getActiveConfig(),
): SessionDefaults {
  const d = cfg.defaults ?? {};
  const rememberedKind = remembered?.kind ?? null;
  const kind = rememberedKind ?? d.kind ?? null;
  return {
    kind,
    kindSource: rememberedKind !== null ? "memory" : kind !== null ? "config" : null,
    profile: remembered?.profile ?? "auto",
    audio: remembered?.audio ?? null,
    crf: remembered?.crf ?? null,
    preset: asPreset(remembered?.preset),
    branding: remembered?.branding ?? d.branding ?? true,
  };
}

/** The visible note for a kind that was not picked in this session. */
export function sessionKindNote(
  kind: MediaKind | null,
  source: SessionDefaults["kindSource"],
  label: string,
): string | null {
  if (kind === null || source === null) return null;
  return source === "memory"
    ? `Using remembered kind ${kind} (${label}) for this folder. Type /kind to change it.`
    : `Using kind ${kind} (${label}) from config defaults.kind. Type /kind to change it.`;
}

/**
 * What to remember after a kind is picked: the kind itself, and a CRF only
 * when a suggestion changed it from the kind's default (so later config
 * edits still apply). Profile and preset reset to "follow the kind".
 */
export function memoryForKindChoice(
  choice: { kind: MediaKind; crf: number | null },
  cfg: PrestronConfig = getActiveConfig(),
): RememberedOptions {
  const base = kindSettings(choice.kind, cfg);
  return {
    kind: choice.kind,
    profile: "auto",
    crf: choice.crf !== base.crf ? choice.crf : null,
    preset: null,
  };
}
