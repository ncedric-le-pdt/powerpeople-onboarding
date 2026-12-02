// File names that came from outside (an applicant's upload, an applicant's own
// name) made safe to become a ZIP entry, a folder, or the name sent to zvoove.
//
// Pure — no Node-only or server-only dependency.

/** Common filesystems allow 255 bytes; the rest is room for a " (2)" suffix. */
export const MAX_FILENAME_BYTES = 200;

const EXTENSIONS_BY_MIME_TYPE: Record<string, readonly string[]> = {
  "application/pdf": ["pdf"],
  "image/jpeg": ["jpg", "jpeg"],
  "image/png": ["png"],
};
const SAFE_EXTENSIONS = new Set(Object.values(EXTENSIONS_BY_MIME_TYPE).flat());
const FALLBACK_BASE = "Dokument";

// Control and format characters: NUL, line breaks, zero-width characters and
// the bidirectional overrides that make "gpj.exe" read as "exe.jpg". Lone
// surrogates and line/paragraph separators go too.
const INVISIBLE_CHARS = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu;
const RESERVED_CHARS = /[\\/:*?"<>|]/g;
// Windows refuses these with any extension.
const WINDOWS_DEVICE_NAME = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;

/** Drops leading dots/spaces (hidden files, "..") and the trailing ones Windows silently removes. */
function trimEdges(value: string): string {
  return value.replace(/^[.\s]+/, "").replace(/[.\s]+$/, "");
}

/** Cuts at a character boundary, never inside one. */
export function truncateToBytes(value: string, maxBytes: number): string {
  const encoder = new TextEncoder();
  let result = "";
  let used = 0;
  for (const char of value) {
    used += encoder.encode(char).length;
    if (used > maxBytes) break;
    result += char;
  }
  return result;
}

/** One name component without invisible characters, separators-free once `replacement` is applied. */
export function cleanNameText(value: string, replacement: string): string {
  return trimEdges(value.normalize("NFC").replace(INVISIBLE_CHARS, "").replace(RESERVED_CHARS, replacement));
}

/**
 * The last path component of `filename`, safe on Windows, macOS and Linux, and
 * ending in an extension that matches `mimeType` (appended when it does not, so
 * "Rechnung.exe" stored as a PDF becomes "Rechnung.exe.pdf"). For a type this
 * application does not accept, the name gets ".bin" unless it already ends in a
 * harmless extension. Umlauts and spaces stay. Running it twice changes nothing.
 */
export function safeDocumentFilename(filename: string, mimeType: string): string {
  const lastComponent = filename.split(/[\\/]/).filter((part) => part.trim() !== "").pop() ?? "";
  const cleaned = cleanNameText(lastComponent, "_");

  const dot = cleaned.lastIndexOf(".");
  const currentExtension = dot > 0 ? cleaned.slice(dot + 1) : "";
  const allowed = EXTENSIONS_BY_MIME_TYPE[mimeType];
  const keepsExtension = allowed
    ? allowed.includes(currentExtension.toLowerCase())
    : SAFE_EXTENSIONS.has(currentExtension.toLowerCase());

  const extension = keepsExtension ? currentExtension : (allowed?.[0] ?? "bin");
  const rawBase = keepsExtension ? cleaned.slice(0, dot) : cleaned;
  let base = trimEdges(truncateToBytes(rawBase, MAX_FILENAME_BYTES - extension.length - 1)) || FALLBACK_BASE;
  if (WINDOWS_DEVICE_NAME.test(base)) {
    base = `_${base}`;
  }
  return `${base}.${extension}`;
}
