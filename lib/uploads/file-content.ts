// What an uploaded file actually IS, judged from its bytes. The browser's file
// name and declared MIME type are claims; this is the check behind them.
//
// Structural only: the signature, the minimum structure a complete file has and,
// for pictures, the dimensions from the header. Nothing is decoded, so no image
// or PDF library ever sees a file that failed here. It is NOT a malware scan: a
// well-formed PDF with active content passes.
//
// Pure — no Node-only or server-only dependency.

/**
 * Highest pixel count accepted for a picture (width x height). Covers an A4 scan
 * at 600 dpi (35 MP) and a 48 MP phone photo; the 9 MB upload limit already keeps
 * real photographs well below this. A flat 120 MP picture is under 1 MB, and
 * decoding one took ~600 MB (interlaced PNG, measured), so the limit is what
 * bounds memory on a 4 GB server, not the file size.
 */
export const MAX_IMAGE_PIXELS = 50_000_000;
/** Highest width or height accepted for a picture. */
export const MAX_IMAGE_EDGE_PX_UPLOAD = 30_000;

export type FileContentRejection =
  /** The bytes are not of the declared type. */
  | "type_mismatch"
  /** Right signature, but truncated or structurally broken. */
  | "damaged"
  /** A picture with more pixels than may be processed. */
  | "image_too_large";

export type FileContentResult = { ok: true } | { ok: false; reason: FileContentRejection };

const OK: FileContentResult = { ok: true };
const reject = (reason: FileContentRejection): FileContentResult => ({ ok: false, reason });

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_SIGNATURE = [0xff, 0xd8, 0xff];
const PDF_HEADER = [0x25, 0x50, 0x44, 0x46, 0x2d]; // %PDF-
const PDF_END = [0x25, 0x25, 0x45, 0x4f, 0x46]; // %%EOF
/** UTF-8 BOM, NUL and ASCII whitespace: harmless bytes some generators put before the PDF header. */
const PDF_LEADING_BYTES = new Set([0xef, 0xbb, 0xbf, 0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20]);
const PDF_MAX_HEADER_OFFSET = 1024;

function matchesAt(bytes: Uint8Array, offset: number, expected: readonly number[]): boolean {
  return offset + expected.length <= bytes.length && expected.every((value, index) => bytes[offset + index] === value);
}

function lastIndexOfSequence(bytes: Uint8Array, sequence: readonly number[], from: number): number {
  for (let offset = bytes.length - sequence.length; offset >= from; offset -= 1) {
    if (matchesAt(bytes, offset, sequence)) return offset;
  }
  return -1;
}

const uint16 = (bytes: Uint8Array, offset: number) => (bytes[offset] << 8) | bytes[offset + 1];
const uint32 = (bytes: Uint8Array, offset: number) => uint16(bytes, offset) * 0x10000 + uint16(bytes, offset + 2);

export function hasImageSignature(bytes: Uint8Array, format: "jpeg" | "png"): boolean {
  return matchesAt(bytes, 0, format === "png" ? PNG_SIGNATURE : JPEG_SIGNATURE);
}

function checkDimensions(width: number, height: number): FileContentResult {
  if (width === 0 || height === 0) return reject("damaged");
  if (width > MAX_IMAGE_EDGE_PX_UPLOAD || height > MAX_IMAGE_EDGE_PX_UPLOAD || width * height > MAX_IMAGE_PIXELS) {
    return reject("image_too_large");
  }
  return OK;
}

function inspectPdf(bytes: Uint8Array): FileContentResult {
  let start = 0;
  while (start < PDF_MAX_HEADER_OFFSET && start < bytes.length && PDF_LEADING_BYTES.has(bytes[start])) start += 1;
  if (!matchesAt(bytes, start, PDF_HEADER)) return reject("type_mismatch");
  return lastIndexOfSequence(bytes, PDF_END, start + PDF_HEADER.length) === -1 ? reject("damaged") : OK;
}

/** IHDR first, every chunk inside the file, at least one IDAT, closed by IEND. */
function inspectPng(bytes: Uint8Array): FileContentResult {
  if (!matchesAt(bytes, 0, PNG_SIGNATURE)) return reject("type_mismatch");

  let offset = PNG_SIGNATURE.length;
  let sawHeader = false;
  let sawData = false;
  // A chunk is length (4), type (4), data, CRC (4).
  while (offset + 12 <= bytes.length) {
    const length = uint32(bytes, offset);
    const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
    const next = offset + 12 + length;
    if (next > bytes.length) return reject("damaged");

    if (!sawHeader) {
      if (type !== "IHDR" || length !== 13) return reject("damaged");
      const dimensions = checkDimensions(uint32(bytes, offset + 8), uint32(bytes, offset + 12));
      if (!dimensions.ok) return dimensions;
      sawHeader = true;
    } else if (type === "IHDR") {
      return reject("damaged");
    } else if (type === "IDAT") {
      sawData = true;
    } else if (type === "IEND") {
      return sawData ? OK : reject("damaged");
    }
    offset = next;
  }
  return reject("damaged");
}

/**
 * Walks the marker segments up to the first scan: a frame header (with the
 * dimensions) must come first, and an end-of-image marker must follow the scan.
 * Bytes after that marker are allowed — phones append depth maps and previews.
 */
function inspectJpeg(bytes: Uint8Array): FileContentResult {
  if (!matchesAt(bytes, 0, JPEG_SIGNATURE)) return reject("type_mismatch");

  let offset = 2;
  let sawFrame = false;
  while (offset < bytes.length) {
    if (bytes[offset] !== 0xff) {
      // Stray bytes between segments are tolerated by every decoder.
      offset += 1;
      continue;
    }
    const marker = bytes[offset + 1];
    if (marker === 0xff) {
      offset += 1; // fill byte
      continue;
    }
    if (marker === undefined || marker === 0xd9) break;
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      offset += 2; // markers without a length
      continue;
    }
    if (offset + 4 > bytes.length) break;
    const length = uint16(bytes, offset + 2);
    if (length < 2 || offset + 2 + length > bytes.length) return reject("damaged");

    const isFrame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isFrame) {
      if (length < 7) return reject("damaged");
      const dimensions = checkDimensions(uint16(bytes, offset + 7), uint16(bytes, offset + 5));
      if (!dimensions.ok) return dimensions;
      sawFrame = true;
    }
    if (marker === 0xda) {
      return sawFrame && lastIndexOfSequence(bytes, [0xff, 0xd9], offset + 2 + length) !== -1 ? OK : reject("damaged");
    }
    offset += 2 + length;
  }
  return reject("damaged");
}

/** Judges the bytes against the MIME type recorded for them. Any other type is a mismatch. */
export function inspectUploadContent(bytes: Uint8Array, mimeType: string): FileContentResult {
  switch (mimeType) {
    case "application/pdf":
      return inspectPdf(bytes);
    case "image/png":
      return inspectPng(bytes);
    case "image/jpeg":
      return inspectJpeg(bytes);
    default:
      return reject("type_mismatch");
  }
}
