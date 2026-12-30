/**
 * Naming module — pure function, no I/O.
 *
 * Builds output filenames from MediaInfo + parsed episode data using
 * configurable templates. Invalid filesystem characters are stripped/replaced.
 */

import type { MediaInfo } from "../probe/index.js";
import type { ParsedEpisode } from "../scanner/episodeParser.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface NamingContext {
  mediaInfo: MediaInfo;
  episode?: ParsedEpisode | null | undefined;
  template?: string | undefined;
  /** Output extension without the dot. Default "mkv". Audio plans pass opus/flac/m4a/mp3. */
  ext?: string | undefined;
  /** Force audio defaults (artist/title template) even when the source has a video stream. */
  audio?: boolean | undefined;
  /** Codec the output will carry (e.g. "hevc" when re-encoding). Defaults to the source codec. */
  outputVideoCodec?: string | undefined;
}

// ---------------------------------------------------------------------------
// Default templates
// ---------------------------------------------------------------------------

const SERIES_TEMPLATE = "{title} - S{season:02}E{episode:02} [{height}p].{ext}";
const AUDIO_TEMPLATE = "{artist} - {title}.{ext}";
const MOVIE_TEMPLATE = "{title} ({year}) [{height}p] [{video_codec}].{ext}";

// ---------------------------------------------------------------------------
// Filesystem-safe character handling
// ---------------------------------------------------------------------------

/** Maximum UTF-8 bytes for a full output file name (leaves room for ".part"). */
export const MAX_FILENAME_BYTES = 200;

const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;

/** Truncate a string to at most `maxBytes` UTF-8 bytes without splitting a code point. */
export function truncateUtf8(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  let out = "";
  let bytes = 0;
  for (const ch of value) {
    const n = Buffer.byteLength(ch, "utf8");
    if (bytes + n > maxBytes) break;
    out += ch;
    bytes += n;
  }
  return out;
}

/**
 * Sanitize a name *stem* (no extension): strips control chars/NUL and characters
 * invalid on Windows/macOS/Linux, collapses whitespace, trims leading/trailing
 * dashes, spaces and dots, and neutralises Windows reserved device names.
 * Does not truncate. May return "" — callers must supply a fallback.
 */
export function sanitizeStem(name: string): string {
  // eslint-disable-next-line no-control-regex
  let safe = name.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");
  safe = safe.replace(/[/\\:*?"<>|]/g, "-");
  safe = safe.replace(/\s{2,}/g, " ").replace(/-{2,}/g, "-");
  safe = safe
    .trim()
    .replace(/^[-\s]+|[-\s]+$/g, "")
    // trailing dots/spaces are illegal on Windows; leading dots hide files / form '..'
    .replace(/^[.\s]+|[.\s]+$/g, "")
    .trim();
  if (WINDOWS_RESERVED.test(safe.split(".")[0] ?? "")) {
    safe = `_${safe}`;
  }
  return safe;
}

/**
 * Strip characters that are invalid on Windows, macOS, or Linux filesystems.
 *
 * Replaces each bad character with '-', strips control characters/NUL, collapses
 * whitespace, trims, and enforces a maximum of 200 UTF-8 bytes. When the name ends
 * in a short extension (".mkv") the *stem* is truncated and the extension is kept.
 * Reserved names, empty results and "."/".." are replaced by a safe fallback only
 * by buildOutputName — this function may return "".
 */
export function sanitizeFilename(name: string, maxBytes = MAX_FILENAME_BYTES): string {
  const extMatch = /(\.[A-Za-z0-9]{1,5})$/.exec(name);
  const ext = extMatch?.[1] ?? "";
  const stem = ext ? name.slice(0, -ext.length) : name;
  let safeStem = sanitizeStem(stem);
  safeStem = truncateUtf8(safeStem, maxBytes - Buffer.byteLength(ext, "utf8")).trim();
  safeStem = safeStem.replace(/[-.\s]+$/g, "");
  if (!safeStem) return ext ? sanitizeStem(name) : "";
  return safeStem + ext;
}

/** Append a suffix to a file name's stem, keeping the extension and the byte limit. */
export function appendToStem(fileName: string, suffix: string): string {
  const m = /(\.[A-Za-z0-9]{1,5})$/.exec(fileName);
  const ext = m?.[1] ?? "";
  const stem = ext ? fileName.slice(0, -ext.length) : fileName;
  const room = MAX_FILENAME_BYTES - Buffer.byteLength(ext + suffix, "utf8");
  return truncateUtf8(stem, room).trimEnd() + suffix + ext;
}

// ---------------------------------------------------------------------------
// Template token substitution
// ---------------------------------------------------------------------------

/** Zero-pad a number to a given width. */
function pad(n: number, width: number): string {
  return String(n).padStart(width, "0");
}

/** Extract a 4-digit year from MediaInfo tags. */
function tagValue(mediaInfo: MediaInfo, key: string): string {
  for (const [k, v] of Object.entries(mediaInfo.tags)) {
    if (k.toLowerCase() === key && v.trim()) return v;
  }
  return "";
}

function extractYear(mediaInfo: MediaInfo): string {
  const tagYear =
    mediaInfo.tags["year"] ??
    mediaInfo.tags["YEAR"] ??
    mediaInfo.tags["date"] ??
    mediaInfo.tags["DATE"];
  if (tagYear) {
    const m = /(\d{4})/.exec(tagYear);
    if (m?.[1]) return m[1];
  }
  // Fall back to the year in the source filename: "Title (2019)" or "Title.2019.1080p"
  const base = mediaInfo.path.split(/[/\\]/).pop() ?? "";
  const fm = /\(((?:19|20)\d{2})\)/.exec(base);
  return fm?.[1] ?? findReleaseYear(stripExt(base))?.year ?? "";
}

/** A standalone 19xx/20xx year inside a release-style name ("Movie.Name.2020.1080p"). */
const RELEASE_YEAR_RE = /(?:^|[.\s_\-[(])((?:19|20)\d{2})(?=$|[.\s_\-\])])/g;

/** Tokens that mark the start of release noise in a file name. */
const RELEASE_TAG_RE =
  /(?:^|[.\s_\-[(])(?:\d{3,4}p|4k|uhd|bluray|blu-ray|bdrip|brrip|web-?dl|webrip|web|hdtv|dvdrip|remux|hdr10?\+?|dv|x26[45]|h\.?26[45]|hevc|avc|aac\d?|ac3|dts|ddp?\d|atmos|10bit|8bit|proper|repack|extended|unrated)(?=$|[.\s_\-\])])/i;

/**
 * The release year is the LAST standalone year before any release tag, not at the very
 * start: "Blade.Runner.2049.2017.2160p" -> 2017, "1917.2019.1080p" -> 2019.
 */
function findReleaseYear(stem: string): { index: number; year: string } | null {
  const tag = RELEASE_TAG_RE.exec(stem);
  const limit = tag ? tag.index : Infinity;
  let found: { index: number; year: string } | null = null;
  for (const m of stem.matchAll(RELEASE_YEAR_RE)) {
    if (m.index > 0 && m.index < limit && m[1]) found = { index: m.index, year: m[1] };
  }
  return found;
}

function stripExt(name: string): string {
  return name.replace(/\.[A-Za-z0-9]{1,5}$/, "");
}

/**
 * Turn a release-style file stem into a readable title:
 * "Movie.Name.2020.1080p.BluRay.x264-GRP" -> "Movie Name".
 * Names that already contain spaces are only trimmed of a trailing "(year)".
 */
export function cleanFilenameTitle(stem: string): string {
  let t = stem;
  const dotted = !t.includes(" ") && /[._]/.test(t);
  const yearAt = findReleaseYear(t);
  const tagAt = RELEASE_TAG_RE.exec(t);
  const cut = Math.min(
    yearAt ? yearAt.index : Infinity,
    tagAt && tagAt.index > 0 ? tagAt.index : Infinity,
  );
  if (Number.isFinite(cut)) t = t.slice(0, cut);
  if (dotted) t = t.replace(/[._]+/g, " ");
  t = t
    .replace(/\s*\(\s*\)\s*$/, "")
    .replace(/[\s.\-_[(]+$/, "")
    .trim();
  return t || stem;
}

/**
 * Substitute all tokens in a template string.
 *
 * Available tokens:
 *   {title}       — show/movie title (sanitized)
 *   {year}        — 4-digit year from tags or ""
 *   {season}      — season number (supports :02 padding)
 *   {season:02}   — zero-padded season
 *   {episode}     — episode number (supports :02 padding)
 *   {episode:02}  — zero-padded episode
 *   {height}      — video height in pixels
 *   {width}       — video width in pixels
 *   {video_codec} — source video codec name
 *   {artist} {album_artist} {album} {track} {disc} {date} {genre}
 *                 — audio tags (empty when absent; track/disc "3/12" -> "3")
 *   {ext}         — output extension ("mkv" unless ctx.ext is set)
 *
 * A "/" in the template creates folders: `{album_artist}/{album}/{track:02} - {title}.{ext}`.
 */
function applyTemplate(template: string, tokens: Record<string, string>): string {
  return template.replace(/\{([^}]+)\}/g, (_match, key: string) => {
    // Handle padding format: {season:02}
    const colonIdx = key.indexOf(":");
    if (colonIdx !== -1) {
      const baseKey = key.slice(0, colonIdx);
      const fmtSpec = key.slice(colonIdx + 1);
      const value = tokens[baseKey] ?? "";
      // Only numeric zero-padding supported (e.g. "02")
      const widthMatch = /^0(\d+)$/.exec(fmtSpec);
      if (widthMatch?.[1]) {
        const width = parseInt(widthMatch[1], 10);
        const n = parseInt(value, 10);
        if (!isNaN(n)) return pad(n, width);
      }
      return value;
    }
    return tokens[key] ?? "";
  });
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Build an output name from naming context, relative to the output directory. Usually a
 * bare file name; templates containing "/" yield "Folder/Sub/File.ext" (segments joined
 * with "/", each sanitized; never absolute and never containing "." or "..").
 *
 * - Uses the series template when episode metadata is present (season + episode > 0).
 * - Falls back to the movie template otherwise.
 * - Falls back to the original stem if title is empty after sanitization.
 */
export function buildOutputName(ctx: NamingContext): string {
  const { mediaInfo, episode } = ctx;
  const { video } = mediaInfo;

  const hasEpisode = episode != null && episode.season > 0 && episode.episode > 0;
  const ext = (ctx.ext ?? "mkv").replace(/^\./, "") || "mkv";
  const isAudio = mediaInfo.mediaClass === "audio" || ctx.audio === true;

  // Determine title: prefer episode show name, then format tags
  let rawTitle: string;
  if (hasEpisode) {
    rawTitle = episode.show;
  } else {
    rawTitle =
      mediaInfo.tags["title"] ??
      mediaInfo.tags["TITLE"] ??
      mediaInfo.tags["show"] ??
      mediaInfo.tags["SHOW"] ??
      "";
  }

  // Fall back to original stem (basename without extension) when title is empty
  if (!rawTitle.trim()) {
    const pathParts = mediaInfo.path.split(/[/\\]/);
    const filename = pathParts[pathParts.length - 1] ?? "";
    // Strip all known video extensions
    rawTitle = filename.replace(
      /\.(mkv|mp4|m4v|avi|mov|ts|webm|wmv|mp3|flac|m4a|aac|ogg|oga|opus|wav|wma|aiff?|alac|ape|wv)$/i,
      "",
    );
    if (!isAudio) rawTitle = cleanFilenameTitle(rawTitle);
  }

  const fallbackStem = (() => {
    const filename = mediaInfo.path.split(/[/\\]/).pop() ?? "";
    return sanitizeStem(filename.replace(/\.[A-Za-z0-9]{1,5}$/, ""));
  })();

  const title = sanitizeStem(rawTitle) || fallbackStem;

  const artist = tagValue(mediaInfo, "artist") || tagValue(mediaInfo, "album_artist");
  const tokens: Record<string, string> = {
    title,
    year: extractYear(mediaInfo),
    season: hasEpisode ? String(episode.season) : "1",
    episode: hasEpisode ? String(episode.episode) : "1",
    height: String(video.height),
    width: String(video.width),
    video_codec: ctx.outputVideoCodec ?? video.codec,
    artist,
    album_artist: tagValue(mediaInfo, "album_artist") || artist,
    album: tagValue(mediaInfo, "album"),
    track: firstNumberPart(tagValue(mediaInfo, "track") || tagValue(mediaInfo, "tracknumber")),
    disc: firstNumberPart(tagValue(mediaInfo, "disc") || tagValue(mediaInfo, "discnumber")),
    date: tagValue(mediaInfo, "date"),
    genre: tagValue(mediaInfo, "genre"),
    ext,
  };

  const template =
    ctx.template ?? (isAudio ? AUDIO_TEMPLATE : hasEpisode ? SERIES_TEMPLATE : MOVIE_TEMPLATE);
  // "/" in a template creates folders (inside Prestron-Encoded). Every segment is rendered
  // and sanitized on its own, so tag values can never add separators or "..".
  const parts = template.split("/");
  const fileTemplate = parts.pop() ?? "";
  const dirs = parts
    .map((seg) => applyTemplate(seg, tokens))
    .map((seg) => cleanSegment(seg))
    .map((seg) => truncateUtf8(seg, MAX_FILENAME_BYTES).replace(/[-.\s]+$/g, ""))
    .map((seg) => (seg === "" || seg === "." || seg === ".." ? UNKNOWN_DIR : seg));

  let rawName = applyTemplate(fileTemplate, tokens);
  rawName = rawName.replace(/\(\s*\)/g, "").replace(/\[\s*\]/g, "");
  // Always produce a file with the output extension: strip any the template added, re-append.
  rawName = rawName.replace(new RegExp(`\\.${ext.replace(/[^A-Za-z0-9]/g, "")}$`, "i"), "");
  let stem = sanitizeStem(rawName);
  stem = truncateUtf8(stem, MAX_FILENAME_BYTES - ext.length - 1).replace(/[-.\s]+$/g, "");
  if (!stem || stem === "." || stem === "..") {
    stem = truncateUtf8(fallbackStem, MAX_FILENAME_BYTES - ext.length - 1) || "Untitled";
  }
  return [...dirs, `${stem}.${ext}`].join("/");
}

/** Folder name used when a folder segment renders empty (e.g. no album tag). */
export const UNKNOWN_DIR = "Unknown";

/** "3/12" -> "3"; trims whitespace. */
function firstNumberPart(v: string): string {
  return (v.split("/")[0] ?? "").trim();
}

/** Sanitize one folder segment of a template (empty brackets removed, unsafe chars replaced). */
function cleanSegment(seg: string): string {
  return sanitizeStem(seg.replace(/\(\s*\)/g, "").replace(/\[\s*\]/g, ""));
}
