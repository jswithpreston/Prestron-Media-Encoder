/**
 * Language tag matching for stream selection. Pure.
 *
 * Matroska and MP4 usually carry ISO 639-2 codes ("eng", "jpn"), sometimes the
 * bibliographic variant ("fre", "ger") or ISO 639-1 ("en", "ja"). Everything is
 * folded to one canonical key so "en", "eng" and "English" compare equal.
 */

/** ISO 639-1 / 639-2B / English name -> canonical ISO 639-2T. */
const ALIASES: Record<string, string> = {
  en: "eng",
  english: "eng",
  ja: "jpn",
  japanese: "jpn",
  fr: "fra",
  fre: "fra",
  french: "fra",
  de: "deu",
  ger: "deu",
  german: "deu",
  es: "spa",
  spanish: "spa",
  it: "ita",
  italian: "ita",
  pt: "por",
  portuguese: "por",
  ru: "rus",
  russian: "rus",
  zh: "zho",
  chi: "zho",
  chinese: "zho",
  ko: "kor",
  korean: "kor",
  nl: "nld",
  dut: "nld",
  dutch: "nld",
  sv: "swe",
  pl: "pol",
  ar: "ara",
  hi: "hin",
  cs: "ces",
  cze: "ces",
  el: "ell",
  gre: "ell",
  fa: "fas",
  per: "fas",
  ro: "ron",
  rum: "ron",
  sk: "slk",
  slo: "slk",
  tr: "tur",
  fi: "fin",
  da: "dan",
  no: "nor",
  nb: "nob",
  hu: "hun",
  he: "heb",
  th: "tha",
  vi: "vie",
  id: "ind",
  uk: "ukr",
};

/** Canonical language key, or null for missing / undetermined tags ("und", "zxx", ...). */
export function normalizeLanguage(tag: string | undefined | null): string | null {
  if (tag === undefined || tag === null) return null;
  // "en-US", "pt_BR" -> primary subtag
  const primary = tag.trim().toLowerCase().split(/[-_]/)[0] ?? "";
  if (primary === "" || primary === "und" || primary === "zxx" || primary === "mul") return null;
  return ALIASES[primary] ?? primary;
}

/** True when the stream's language tag is one of `wanted` (any spelling). */
export function languageMatches(tag: string | undefined, wanted: readonly string[]): boolean {
  const lang = normalizeLanguage(tag);
  if (lang === null) return false;
  return wanted.some((w) => normalizeLanguage(w) === lang);
}

const COMMENTARY_RE = /\bcommentar(?:y|ies)\b|\bdirector'?s comments?\b|\bkommentar\b/i;

/** True when a stream title marks it as a commentary track. */
export function isCommentaryTitle(title: string | undefined): boolean {
  return title !== undefined && COMMENTARY_RE.test(title);
}
