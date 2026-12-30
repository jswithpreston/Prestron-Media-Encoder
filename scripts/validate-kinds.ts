/**
 * Validation harness: run every applicable media kind over a folder and
 * write a size / time / verify report.
 *
 *   npx tsx scripts/validate-kinds.ts <folder> [--kinds anime,movie,...]
 *       [--out report.md] [--out-dir <dir>] [--force] [--ffmpeg-path p] [--ffprobe-path p]
 *
 * For each media file and each applicable kind (video kinds for video files,
 * "music" for audio files) the plan is built exactly as `prestron encode`
 * would build it, the output is encoded into a fresh temporary directory
 * (never next to the originals, never overwriting anything), verified with
 * the same checks as a real batch and then probed for a stream summary.
 *
 * The source folder is treated as read-only: nothing is written inside it,
 * output and report paths inside it are refused, and a before/after snapshot
 * of every file (size + mtime) is compared at the end.
 *
 * Writes <out>.md and <out>.json (default: <out-dir>/report.md|json).
 * Exit code: 0 all ok, 1 any encode/verify failure or the source changed, 2 usage.
 */

import { mkdir, mkdtemp, readdir, rename, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";

import { scanDirectory, type ScannedFile } from "../src/core/scanner/index.js";
import { probeFile, type MediaInfo } from "../src/core/probe/index.js";
import { buildArgs } from "../src/core/ffmpeg/argBuilder.js";
import { runEncode } from "../src/core/ffmpeg/runner.js";
import { verifyOutput, buildVerifyOptions, type VerifyResult } from "../src/core/verify/index.js";
import type { EncodePlan } from "../src/core/policy/planBuilder.js";
import { execaRunner } from "../src/platform/execaRunner.js";
import { getCapabilities } from "../src/cli/getCapabilities.js";
import { resolveBinaries } from "../src/cli/binaries.js";
import { DEFAULT_OPTIONS } from "../src/cli/batchOptions.js";
import { buildFilePlan, disambiguateRunFiles } from "../src/cli/batchRunner.js";
import { MEDIA_KINDS, isMediaKind, scanOptionsForKind, type MediaKind } from "../src/cli/kinds.js";
import { formatBytes } from "../src/cli/format.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface StreamSummary {
  video: string | null;
  hdr: string;
  audio: string[];
  subtitles: string[];
  chapters: number;
  attachments: number;
  coverArt: number;
  durationSecs: number;
}

type RowStatus = "ok" | "verify-failed" | "encode-failed" | "plan-error" | "probe-error";

interface Row {
  file: string;
  kind: MediaKind;
  status: RowStatus;
  output: string | null;
  videoAction: string | null;
  profile: string | null;
  crf: number | null;
  preset: string | null;
  audioCodec: string | null;
  sourceBytes: number;
  outputBytes: number | null;
  /** output / source */
  ratio: number | null;
  encodeSecs: number | null;
  verifySecs: number | null;
  /** Source seconds encoded per wall-clock second. */
  speed: number | null;
  verify: VerifyResult | null;
  error: string | null;
  planWarnings: string[];
  dropped: string[];
  source: StreamSummary | null;
  result: StreamSummary | null;
  /** Differences between source and output summaries worth eyeballing. */
  diffs: string[];
}

interface Snapshot {
  files: Map<string, { size: number; mtimeMs: number }>;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function usage(msg?: string): never {
  if (msg) console.error(`validate-kinds: ${msg}\n`);
  console.error(
    "Usage: npx tsx scripts/validate-kinds.ts <folder> [--kinds anime,movie,...] [--out report.md]\n" +
      "       [--out-dir <dir>] [--force] [--ffmpeg-path <p>] [--ffprobe-path <p>]\n\n" +
      `Kinds: ${MEDIA_KINDS.join(", ")} (default: all applicable)`,
  );
  process.exit(2);
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

async function snapshot(dir: string): Promise<Snapshot> {
  const files = new Map<string, { size: number; mtimeMs: number }>();
  const walk = async (d: string): Promise<void> => {
    for (const e of await readdir(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.isFile()) {
        const s = await stat(p);
        files.set(p, { size: s.size, mtimeMs: s.mtimeMs });
      }
    }
  };
  await walk(dir);
  return { files };
}

function compareSnapshots(a: Snapshot, b: Snapshot): string[] {
  const out: string[] = [];
  for (const [p, v] of a.files) {
    const w = b.files.get(p);
    if (!w) out.push(`removed: ${p}`);
    else if (w.size !== v.size || w.mtimeMs !== v.mtimeMs) out.push(`modified: ${p}`);
  }
  for (const p of b.files.keys()) if (!a.files.has(p)) out.push(`added: ${p}`);
  return out;
}

function summarize(m: MediaInfo): StreamSummary {
  const v = m.video;
  const isAudioOnly = m.mediaClass === "audio";
  const hdrParts: string[] = [];
  if (!isAudioOnly) {
    hdrParts.push(v.hdrFormat ?? (v.isHdr ? "HDR" : "SDR"));
    if (v.colorTransfer) hdrParts.push(`trc=${v.colorTransfer}`);
    if (v.masteringDisplay) hdrParts.push("mastering-display");
    if (v.maxCll) hdrParts.push(`max-cll=${v.maxCll}`);
    if (v.isHdr10Plus) hdrParts.push("HDR10+");
    if (v.doviProfile !== undefined) hdrParts.push(`DV-p${String(v.doviProfile)}`);
  }
  const lang = (l: string | undefined): string => (l ? ` ${l}` : "");
  return {
    video: isAudioOnly
      ? null
      : `${v.codec} ${String(v.width)}x${String(v.height)} ${v.pixFmt} ${v.fps.toFixed(3)}fps`,
    hdr: isAudioOnly ? "n/a" : hdrParts.join(" "),
    audio: m.audio.map(
      (a) =>
        `${a.codec} ${String(a.channels)}ch${a.bitrateKbps ? ` ${String(Math.round(a.bitrateKbps))}k` : ""}${lang(a.language)}`,
    ),
    subtitles: m.subtitles.map(
      (s) => `${s.codec}${lang(s.language)}${s.isForced ? " forced" : ""}`,
    ),
    chapters: m.chapterCount,
    attachments: m.attachmentCount,
    coverArt: m.coverArt?.length ?? 0,
    durationSecs: m.durationSecs,
  };
}

function diffSummaries(src: StreamSummary, out: StreamSummary, plan: EncodePlan): string[] {
  const d: string[] = [];
  if (plan.mediaClass === "audio") {
    if (out.audio.length !== 1)
      d.push(`audio streams: expected 1, got ${String(out.audio.length)}`);
    if (src.coverArt > 0 && out.coverArt === 0) d.push("cover art not kept");
    return d;
  }
  if (src.audio.length !== out.audio.length) {
    d.push(`audio streams ${String(src.audio.length)} -> ${String(out.audio.length)}`);
  }
  if (src.subtitles.length !== out.subtitles.length) {
    d.push(`subtitle streams ${String(src.subtitles.length)} -> ${String(out.subtitles.length)}`);
  }
  if (src.chapters !== out.chapters) {
    d.push(`chapters ${String(src.chapters)} -> ${String(out.chapters)}`);
  }
  if (src.attachments !== out.attachments) {
    d.push(`attachments ${String(src.attachments)} -> ${String(out.attachments)}`);
  }
  if (src.coverArt !== out.coverArt) {
    d.push(`cover art ${String(src.coverArt)} -> ${String(out.coverArt)}`);
  }
  for (const tag of ["mastering-display", "max-cll", "HDR10+", "DV-p"]) {
    if (src.hdr.includes(tag) && !out.hdr.includes(tag)) d.push(`HDR side data lost: ${tag}`);
  }
  if (Math.abs(src.durationSecs - out.durationSecs) > Math.max(1.5, src.durationSecs * 0.005)) {
    d.push(`duration ${src.durationSecs.toFixed(2)}s -> ${out.durationSecs.toFixed(2)}s`);
  }
  return d;
}

function emptyRow(file: string, kind: MediaKind, sourceBytes: number): Row {
  return {
    file,
    kind,
    status: "ok",
    output: null,
    videoAction: null,
    profile: null,
    crf: null,
    preset: null,
    audioCodec: null,
    sourceBytes,
    outputBytes: null,
    ratio: null,
    encodeSecs: null,
    verifySecs: null,
    speed: null,
    verify: null,
    error: null,
    planWarnings: [],
    dropped: [],
    source: null,
    result: null,
    diffs: [],
  };
}

const fmtNum = (n: number | null, digits = 2, suffix = ""): string =>
  n === null ? "-" : `${n.toFixed(digits)}${suffix}`;
const cell = (s: string): string => s.replace(/\|/g, "\\|").replace(/\n/g, " ");

function renderMarkdown(
  meta: Record<string, string>,
  rows: Row[],
  sourceChanges: string[],
): string {
  const lines: string[] = ["# Prestron kind validation report", ""];
  for (const [k, v] of Object.entries(meta)) lines.push(`- **${k}:** ${v}`);
  lines.push(
    `- **Source folder unchanged:** ${sourceChanges.length === 0 ? "yes" : `NO (${String(sourceChanges.length)} change(s))`}`,
  );
  const ok = rows.filter((r) => r.status === "ok").length;
  lines.push(`- **Results:** ${String(ok)}/${String(rows.length)} ok`, "");
  for (const c of sourceChanges) lines.push(`  - ${c}`);

  lines.push(
    "| File | Kind | Status | Action | CRF/preset | Source | Output | Ratio | Encode | Speed | Verify | Diffs |",
    "| ---- | ---- | ------ | ------ | ---------- | ------ | ------ | ----- | ------ | ----- | ------ | ----- |",
  );
  for (const r of rows) {
    const verify = r.verify
      ? r.verify.ok
        ? `ok${r.verify.warnings?.length ? ` (${r.verify.warnings.join(", ")})` : ""}`
        : `FAIL ${r.verify.failedCheck ?? ""}`
      : "-";
    lines.push(
      "| " +
        [
          cell(r.file),
          r.kind,
          r.status,
          r.videoAction ?? "-",
          r.audioCodec && r.videoAction === "none"
            ? r.audioCodec
            : `${r.crf === null ? "-" : String(r.crf)}/${r.preset ?? "-"}`,
          formatBytes(r.sourceBytes),
          r.outputBytes === null ? "-" : formatBytes(r.outputBytes),
          fmtNum(r.ratio, 3),
          fmtNum(r.encodeSecs, 1, "s"),
          fmtNum(r.speed, 2, "x"),
          cell(verify),
          cell(r.diffs.length ? r.diffs.join("; ") : "-"),
        ].join(" | ") +
        " |",
    );
  }

  lines.push("", "## Details", "");
  for (const r of rows) {
    lines.push(`### ${r.file} [${r.kind}]`, "");
    lines.push(`- Status: ${r.status}${r.error ? ` - ${cell(r.error)}` : ""}`);
    if (r.output) lines.push(`- Output: \`${r.output}\``);
    if (r.profile) {
      lines.push(
        `- Plan: ${r.videoAction ?? "?"}, profile ${r.profile}, CRF ${r.crf === null ? "-" : String(r.crf)}, preset ${r.preset ?? "-"}${r.audioCodec ? `, audio ${r.audioCodec}` : ", audio copy"}`,
      );
    }
    if (r.verifySecs !== null) lines.push(`- Verify time: ${r.verifySecs.toFixed(1)}s`);
    for (const w of r.planWarnings) lines.push(`- Plan warning: ${cell(w)}`);
    for (const dr of r.dropped) lines.push(`- Dropped: ${cell(dr)}`);
    for (const [label, s] of [
      ["Source", r.source],
      ["Output", r.result],
    ] as const) {
      if (!s) continue;
      lines.push(
        `- ${label}: video ${s.video ?? "none"}; HDR ${s.hdr}; audio [${s.audio.join(", ")}]; subs [${s.subtitles.join(", ")}]; chapters ${String(s.chapters)}; attachments ${String(s.attachments)}; cover ${String(s.coverArt)}; ${s.durationSecs.toFixed(2)}s`,
      );
    }
    for (const d of r.diffs) lines.push(`- Diff: ${d}`);
    lines.push("");
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      allowPositionals: true,
      options: {
        kinds: { type: "string" },
        out: { type: "string" },
        "out-dir": { type: "string" },
        force: { type: "boolean", default: false },
        "ffmpeg-path": { type: "string" },
        "ffprobe-path": { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    usage(err instanceof Error ? err.message : String(err));
  }
  const { values, positionals } = parsed;
  if (values.help) usage();
  const folderArg = positionals[0];
  if (positionals.length !== 1 || folderArg === undefined) usage("expected exactly one <folder>");
  const sourceDir = resolve(folderArg);
  if (!(await stat(sourceDir).catch(() => null))?.isDirectory()) {
    usage(`not a directory: ${sourceDir}`);
  }

  const kinds: MediaKind[] = [];
  for (const k of (values.kinds ?? MEDIA_KINDS.join(",")).split(",").map((s) => s.trim())) {
    if (!k) continue;
    if (!isMediaKind(k)) usage(`unknown kind "${k}"`);
    if (!kinds.includes(k)) kinds.push(k);
  }
  if (kinds.length === 0) usage("no kinds selected");

  // --- Output locations: never inside the source folder ---
  const baseOut = values["out-dir"] ? resolve(values["out-dir"]) : tmpdir();
  if (isInside(sourceDir, baseOut)) usage(`--out-dir must not be inside ${sourceDir}`);
  const reportPaths = (base: string): [string, string] => {
    const md = extname(base) === ".md" ? base : `${base}.md`;
    return [md, md.replace(/\.md$/, ".json")];
  };
  if (values.out !== undefined) {
    const explicit = resolve(values.out);
    if (isInside(sourceDir, explicit)) usage(`--out must not be inside ${sourceDir}`);
    for (const p of reportPaths(explicit)) {
      if (existsSync(p)) usage(`refusing to overwrite existing report ${p}`);
    }
  }
  await mkdir(baseOut, { recursive: true });
  const runDir = await mkdtemp(join(baseOut, "prestron-validate-"));
  const [mdPath, jsonPath] = reportPaths(
    values.out !== undefined ? resolve(values.out) : join(runDir, "report.md"),
  );

  const bins = resolveBinaries({
    ffmpegPath: values["ffmpeg-path"],
    ffprobePath: values["ffprobe-path"],
  });
  const caps = await getCapabilities(bins.ffmpegPath);

  const controller = new AbortController();
  // A function (not a property read) so the checks are not narrowed away across awaits.
  const aborted = (): boolean => controller.signal.aborted;
  process.on("SIGINT", () => {
    console.error("\nInterrupted; stopping after the current step.");
    controller.abort();
  });

  const before = await snapshot(sourceDir);
  const started = new Date();
  console.error(`Source:  ${sourceDir}`);
  console.error(`Outputs: ${runDir}`);
  console.error(`Kinds:   ${kinds.join(", ")}\n`);

  const probeCache = new Map<string, MediaInfo | Error>();
  const probe = async (path: string): Promise<MediaInfo | Error> => {
    const hit = probeCache.get(path);
    if (hit) return hit;
    let r: MediaInfo | Error;
    try {
      r = await probeFile(path, execaRunner, {
        ffprobeBinary: bins.ffprobePath,
        timeoutMs: 60_000,
      });
    } catch (err) {
      r = err instanceof Error ? err : new Error(String(err));
    }
    probeCache.set(path, r);
    return r;
  };

  const rows: Row[] = [];
  const meta: Record<string, string> = {
    Started: started.toISOString(),
    Source: `\`${sourceDir}\``,
    Outputs: `\`${runDir}\``,
    Kinds: kinds.join(", "),
    FFmpeg: `${caps.version.raw} (${bins.ffmpegPath})`,
    Force: String(values.force),
  };
  const writeReports = async (changes: string[]): Promise<void> => {
    await writeFile(jsonPath, JSON.stringify({ meta, sourceChanges: changes, rows }, null, 2));
    await writeFile(mdPath, renderMarkdown(meta, rows, changes));
  };

  for (const kind of kinds) {
    if (aborted()) break;
    const scan = await scanDirectory(sourceDir, scanOptionsForKind(kind));
    const planned: { sf: ScannedFile; plan: EncodePlan; mediaInfo: MediaInfo }[] = [];
    for (const sf of scan.files) {
      const rel = relative(sourceDir, sf.path);
      const mi = await probe(sf.path);
      if (mi instanceof Error) {
        rows.push({
          ...emptyRow(rel, kind, sf.sizeBytes),
          status: "probe-error",
          error: mi.message,
        });
        continue;
      }
      try {
        const plan = buildFilePlan(sf, mi, caps, { ...DEFAULT_OPTIONS, kind, force: values.force });
        // Redirect into the run dir, mirroring the source layout.
        const outDir = join(runDir, kind, relative(sourceDir, dirname(sf.path)));
        const outputFile = join(outDir, basename(plan.outputFile));
        planned.push({
          sf,
          mediaInfo: mi,
          plan: {
            ...plan,
            outputFile,
            partFile: `${outputFile}.part`,
            estimatedOutputDir: outDir,
          },
        });
      } catch (err) {
        rows.push({
          ...emptyRow(rel, kind, sf.sizeBytes),
          status: "plan-error",
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    for (const { sf, plan, mediaInfo } of disambiguateRunFiles(planned)) {
      if (aborted()) break;
      const rel = relative(sourceDir, sf.path);
      const row: Row = {
        ...emptyRow(rel, kind, mediaInfo.sizeBytes),
        output: plan.outputFile,
        videoAction: plan.videoAction,
        profile: plan.profile.name,
        crf: plan.videoAction === "encode" ? plan.profile.crf : null,
        preset: plan.videoAction === "encode" ? plan.profile.preset : null,
        audioCodec: plan.audio?.codec ?? null,
        planWarnings: plan.warnings,
        dropped: (plan.droppedStreams ?? []).map(
          (d) => `#${String(d.index)} ${d.type}/${d.codec}: ${d.reason}`,
        ),
        source: summarize(mediaInfo),
      };
      rows.push(row);
      if (!isInside(runDir, plan.partFile) || isInside(sourceDir, plan.partFile)) {
        row.status = "plan-error";
        row.error = `refusing to write outside the run dir: ${plan.partFile}`;
        continue;
      }
      if (existsSync(plan.outputFile) || existsSync(plan.partFile)) {
        row.status = "plan-error";
        row.error = `output already exists, not overwriting: ${plan.outputFile}`;
        continue;
      }
      await mkdir(dirname(plan.partFile), { recursive: true });
      process.stderr.write(`[${kind}] ${rel} ... `);

      const enc = await runEncode(buildArgs(plan, caps), {
        ffmpegBinary: bins.ffmpegPath,
        sourceDurationSecs: mediaInfo.durationSecs,
        signal: controller.signal,
      });
      row.encodeSecs = enc.durationMs / 1000;
      row.speed = enc.durationMs > 0 ? mediaInfo.durationSecs / (enc.durationMs / 1000) : null;
      if (!enc.ok) {
        row.status = "encode-failed";
        row.error = enc.error ?? `ffmpeg exited ${String(enc.exitCode)}`;
        process.stderr.write("encode FAILED\n");
        await writeReports([]);
        continue;
      }

      const t0 = Date.now();
      row.verify = await verifyOutput(
        plan.partFile,
        execaRunner,
        { ...buildVerifyOptions(mediaInfo, plan), signal: controller.signal },
        bins.ffprobePath,
        bins.ffmpegPath,
      );
      row.verifySecs = (Date.now() - t0) / 1000;
      // Keep the output either way (named .part when verify failed) so it can be inspected.
      const finalPath = row.verify.ok ? plan.outputFile : plan.partFile;
      if (row.verify.ok) await rename(plan.partFile, plan.outputFile);
      row.output = finalPath;
      row.status = row.verify.ok ? "ok" : "verify-failed";
      if (!row.verify.ok) row.error = `verify failed: ${row.verify.failedCheck ?? "unknown"}`;

      const outInfo = await probe(finalPath);
      if (!(outInfo instanceof Error)) {
        row.outputBytes = outInfo.sizeBytes;
        row.result = summarize(outInfo);
        row.diffs = diffSummaries(row.source ?? summarize(mediaInfo), row.result, plan);
      } else {
        row.outputBytes = (await stat(finalPath)).size;
      }
      row.ratio = row.sourceBytes > 0 ? row.outputBytes / row.sourceBytes : null;
      process.stderr.write(
        `${row.status} ${formatBytes(row.sourceBytes)} -> ${formatBytes(row.outputBytes)} ` +
          `(${fmtNum(row.ratio, 3)}) ${fmtNum(row.encodeSecs, 1, "s")} ${fmtNum(row.speed, 2, "x")}\n`,
      );
      await writeReports([]);
    }
  }

  const changes = compareSnapshots(before, await snapshot(sourceDir));
  meta["Finished"] = new Date().toISOString();
  if (aborted()) meta["Interrupted"] = "yes";
  await writeReports(changes);

  const failed = rows.filter((r) => r.status !== "ok").length;
  console.error(`\n${String(rows.length - failed)}/${String(rows.length)} ok`);
  if (changes.length > 0) console.error(`SOURCE FOLDER CHANGED:\n  ${changes.join("\n  ")}`);
  console.error(`Report: ${mdPath}\n        ${jsonPath}`);
  return failed > 0 || changes.length > 0 || aborted() ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error("validate-kinds:", err instanceof Error ? err.message : String(err));
    process.exit(1);
  },
);
