/**
 * `prestron kinds [--json]` — list media kinds, their defaults and the option ids
 * accepted by `--option` on encode/resume.
 */
import { Command } from "commander";
import { listKindPresets, kindSettings } from "./kinds.js";

export interface KindListing {
  kind: string;
  label: string;
  description: string;
  mediaClass: "video" | "audio";
  profile: string;
  crf: number | null;
  preset: string | null;
  namingTemplate: string;
  notes: string[];
  options: { id: string; label: string; group: string | null; apply: Record<string, unknown> }[];
}

/** Pure: the data `prestron kinds` prints. */
export function listKinds(): KindListing[] {
  return listKindPresets().map((p) => {
    const s = kindSettings(p.kind);
    return {
      kind: p.kind,
      label: p.label,
      description: p.description,
      mediaClass: p.mediaClass ?? "video",
      profile: s.profile,
      crf: s.crf,
      preset: s.preset,
      namingTemplate: p.namingTemplate,
      notes: [...p.notes],
      options: p.options.map((o) => ({
        id: o.id,
        label: o.label,
        group: o.group ?? null,
        apply: { ...o.apply },
      })),
    };
  });
}

/** Pure: human-readable listing. */
export function formatKinds(kinds: readonly KindListing[]): string {
  const lines: string[] = [];
  for (const k of kinds) {
    const head =
      k.mediaClass === "audio"
        ? "audio only"
        : `profile ${k.profile}, CRF ${k.crf === null ? "auto" : String(k.crf)}, preset ${k.preset ?? "auto"}`;
    lines.push(`${k.kind} (${k.label}): ${head}`);
    lines.push(`  ${k.description}`);
    if (k.options.length > 0) {
      const w = Math.max(...k.options.map((o) => o.id.length));
      for (const o of k.options) lines.push(`    --option ${o.id.padEnd(w)}  ${o.label}`);
    }
    lines.push("");
  }
  lines.push(
    'Options in the same group replace each other (e.g. two CRF choices); "prestron kinds --json" shows groups and effects.',
  );
  return lines.join("\n");
}

export function makeKindsCommand(): Command {
  return new Command("kinds")
    .description("List media kinds and the option ids accepted by --option")
    .option("--json", "Output as JSON")
    .action((options: { json?: boolean }) => {
      const kinds = listKinds();
      if (options.json) console.log(JSON.stringify(kinds, null, 2));
      else console.log(formatKinds(kinds));
    });
}
