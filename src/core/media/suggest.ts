/**
 * Guess which media kind a set of files is, from scan and (optional) probe data.
 * Pure and heuristic: returns every kind ranked by score with a human reason.
 */

import { extname, basename } from "node:path";
import type { MediaInfo } from "../probe/index.js";
import type { ParsedEpisode } from "../scanner/episodeParser.js";
import { MEDIA_KINDS, type MediaKind } from "./kind.js";
import { AUDIO_EXTENSIONS } from "./extensions.js";

/** The subset of ScannedFile (plus optional probe data) the suggester reads. */
export interface SuggestFileInfo {
  path: string;
  parentDir?: string | undefined;
  episode?: ParsedEpisode | null | undefined;
  mediaInfo?: MediaInfo | undefined;
}

export interface KindSuggestion {
  kind: MediaKind;
  /** 0-1; higher is more likely. */
  score: number;
  reason: string;
}

const CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/;
const FANSUB_RE = /^\s*\[[^\]]+\]/;
const CRC_RE = /\[[0-9A-Fa-f]{8}\]/;
const SXXEXX_RE = /\bS\d{1,2}E\d{1,3}\b|\b\d{1,2}x\d{2}\b/i;
const ARTIST_TITLE_RE = /^[^-]{2,60}\s-\s[^-]{2,80}$/;
const MV_DIR_RE = /music\s*videos?|\bmvs?\b|\bpv\b|\bvideoclips?\b/i;
const MUSIC_DIR_RE = /\b(music|albums?|discography|flac|mp3|soundtracks?|ost)\b/i;

function isAudioFile(f: SuggestFileInfo): boolean {
  if (f.mediaInfo) return f.mediaInfo.mediaClass === "audio";
  return AUDIO_EXTENSIONS.has(extname(f.path).toLowerCase());
}

function tagOf(info: MediaInfo | undefined, key: string): string | undefined {
  if (!info) return undefined;
  for (const [k, v] of Object.entries(info.tags)) if (k.toLowerCase() === key) return v;
  return undefined;
}

/** Rank media kinds for a set of files; element 0 is the best guess. Never empty. */
export function suggestKind(files: readonly SuggestFileInfo[]): KindSuggestion[] {
  const n = files.length;
  const result = (scores: Record<MediaKind, [number, string]>): KindSuggestion[] =>
    MEDIA_KINDS.map((kind) => ({ kind, score: scores[kind][0], reason: scores[kind][1] })).sort(
      (a, b) => b.score - a.score,
    );

  if (n === 0) {
    return result({
      anime: [0, "No files to inspect"],
      series: [0, "No files to inspect"],
      movie: [0.3, "No files to inspect; defaulting to movies"],
      music: [0, "No files to inspect"],
      musicVideo: [0, "No files to inspect"],
    });
  }

  const audioFiles = files.filter(isAudioFile);
  const videoFiles = files.filter((f) => !isAudioFile(f));
  const audioFrac = audioFiles.length / n;

  let animeHits = 0;
  let seriesHits = 0;
  let mvHits = 0;
  for (const f of videoFiles) {
    const stem = basename(f.path, extname(f.path));
    const dirName = f.parentDir ? basename(f.parentDir) : "";
    const info = f.mediaInfo;
    const jpnAudio = info?.audio.some((a) => /^(ja|jpn)$/i.test(a.language ?? "")) ?? false;
    const assSubs = info?.subtitles.some((s) => /^(ass|ssa)$/i.test(s.codec)) ?? false;
    const animeSignals =
      (FANSUB_RE.test(stem) ? 1 : 0) +
      (CRC_RE.test(stem) ? 1 : 0) +
      (CJK_RE.test(stem) || CJK_RE.test(dirName) ? 1 : 0) +
      (jpnAudio ? 1 : 0) +
      (assSubs ? 1 : 0);
    const hasEpisode = f.episode != null || SXXEXX_RE.test(stem);
    const short = info !== undefined && info.durationSecs > 0 && info.durationSecs <= 720;
    const hasMusicTags = tagOf(info, "artist") !== undefined || tagOf(info, "album") !== undefined;
    const looksMv =
      !hasEpisode &&
      (MV_DIR_RE.test(dirName) ||
        (short && (hasMusicTags || ARTIST_TITLE_RE.test(stem))) ||
        (hasMusicTags && info === undefined));

    if (looksMv) mvHits++;
    else if (animeSignals >= 1 && (hasEpisode || animeSignals >= 2)) animeHits++;
    else if (hasEpisode) seriesHits++;
  }

  const v = Math.max(videoFiles.length, 1);
  const hasMusicDir = files.some((f) => f.parentDir && MUSIC_DIR_RE.test(basename(f.parentDir)));
  const pct = (x: number, of: number): string => `${String(x)} of ${String(of)}`;

  const musicScore = audioFrac >= 0.5 ? 0.7 + 0.29 * audioFrac : 0.05 * audioFrac;
  const animeScore = (animeHits / v) * 0.9 * (1 - audioFrac);
  const seriesScore = (seriesHits / v) * 0.85 * (1 - audioFrac);
  const mvScore = (mvHits / v) * 0.8 * (1 - audioFrac);
  const movieBase = videoFiles.length > 0 ? 0.35 : 0;
  const claimed = animeScore + seriesScore + mvScore;
  const movieScore = Math.max(0, movieBase - claimed * 0.5) * (1 - audioFrac);

  const r2 = (x: number): number => Math.round(Math.min(x, 0.99) * 100) / 100;
  return result({
    music: [
      r2(musicScore + (hasMusicDir && audioFrac > 0 ? 0.01 : 0)),
      audioFrac >= 0.5
        ? `${pct(audioFiles.length, n)} files are audio-only`
        : "Few or no audio-only files",
    ],
    anime: [
      r2(animeScore),
      animeHits > 0
        ? `${pct(animeHits, v)} videos have fansub [Group]/CRC tags, CJK names, Japanese audio or ASS subtitles`
        : "No fansub, CJK or Japanese-audio signals",
    ],
    series: [
      r2(seriesScore),
      seriesHits > 0
        ? `${pct(seriesHits, v)} videos have SxxExx or episode numbering`
        : "No episode numbering found",
    ],
    musicVideo: [
      r2(mvScore),
      mvHits > 0
        ? `${pct(mvHits, v)} videos are short, named "Artist - Title" or carry music tags`
        : "No short videos with music naming or tags",
    ],
    movie: [
      r2(movieScore),
      videoFiles.length > 0
        ? "Standalone video files without episode or music signals"
        : "No video files",
    ],
  });
}
