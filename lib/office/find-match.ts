/**
 * Client-safe name matching for find-in-table. Mirrors the SQL matcher internal_name_search_match:
 * case-insensitive, whitespace tolerant, ä/ö/ü/ß folded (Müller = Mueller); every word of the term must occur in
 * "first last" or "last first".
 */

const FOLDS: [RegExp, string][] = [
  [/ä/g, "ae"],
  [/ö/g, "oe"],
  [/ü/g, "ue"],
  [/ß/g, "ss"],
  [/[\s  ]+/g, " "],
];

export function normalizeSearch(text: string | null | undefined): string {
  let value = (text ?? "").toLowerCase();
  for (const [pattern, replacement] of FOLDS) value = value.replace(pattern, replacement);
  return value.trim();
}

export function searchTokens(term: string | null | undefined): string[] {
  const normalized = normalizeSearch(term);
  return normalized === "" ? [] : normalized.split(" ");
}

export function nameMatches(firstName: string | null, lastName: string | null, term: string | null | undefined): boolean {
  const tokens = searchTokens(term);
  if (tokens.length === 0) return false;
  const first = normalizeSearch(firstName);
  const last = normalizeSearch(lastName);
  const haystack = `${first} ${last} ${last} ${first}`;
  return tokens.every((token) => haystack.includes(token));
}

const ESCAPE = /[.*+?^${}()|[\]\\]/g;

/** A pattern for one folded token that also finds the umlaut spelling in the displayed text (ue -> ue|ü ...). */
function tokenPattern(token: string): string {
  return token
    .replace(ESCAPE, "\\$&")
    .replace(/ae/g, "(?:ae|ä)")
    .replace(/oe/g, "(?:oe|ö)")
    .replace(/ue/g, "(?:ue|ü)")
    .replace(/ss/g, "(?:ss|ß)")
    .replace(/ä/g, "(?:ä|ae)")
    .replace(/ö/g, "(?:ö|oe)")
    .replace(/ü/g, "(?:ü|ue)")
    .replace(/ß/g, "(?:ß|ss)");
}

export type TextPart = { text: string; match: boolean };

/** Splits a displayed name into matching and non-matching parts for the characters the search term hit. */
export function highlightParts(text: string, term: string | null | undefined): TextPart[] {
  const tokens = searchTokens(term);
  if (tokens.length === 0 || text === "") return [{ text, match: false }];
  const pattern = new RegExp(tokens.map(tokenPattern).join("|"), "gi");
  const parts: TextPart[] = [];
  let last = 0;
  for (const m of text.matchAll(pattern)) {
    if (m[0] === "") continue;
    const index = m.index ?? 0;
    if (index > last) parts.push({ text: text.slice(last, index), match: false });
    parts.push({ text: m[0], match: true });
    last = index + m[0].length;
  }
  if (last < text.length) parts.push({ text: text.slice(last), match: false });
  return parts.length > 0 ? parts : [{ text, match: false }];
}
