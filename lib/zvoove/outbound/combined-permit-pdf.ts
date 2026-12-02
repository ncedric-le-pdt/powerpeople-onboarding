import { createHash } from "node:crypto";
import { PDFDocument, type PDFImage } from "pdf-lib";
import sharp from "sharp";
import { hasImageSignature, MAX_IMAGE_PIXELS } from "@/lib/uploads/file-content";

// Front + back of a permit document -> ONE PDF (Vorseite first).
//
// Pure: bytes in, bytes out. No Storage, no Zvoove, no logging of content.
// The originals are never touched — the caller hands over the stored bytes.
//
//   PDF   every page is copied, in order (multi-page PDFs stay complete)
//   JPEG  one A4 page, picture scaled to fit and centered
//   PNG   one A4 page, same layout
//
// Pictures are re-encoded for the export (see normalizeImage): upright by
// EXIF orientation, at most 2400 px on the long edge, sRGB, white where
// transparent, JPEG q85 / 4:4:4, and WITHOUT any metadata (EXIF incl. GPS,
// XMP, IPTC, ICC). That keeps a combined pair around 1-2.5 MiB instead of
// the multi-MiB phone originals. Always applied, never "keep the original
// if smaller", because the original would carry its metadata. PDF sources
// are copied as they are.
//
// Output is deterministic for identical input (fixed metadata dates, no
// random document id), so a retry builds the same file. Idempotency does
// NOT depend on that, though: the export evidence key is derived from the
// SOURCE hashes (see combinedEvidenceChecksum), never from these bytes.

export type PermitSourceFile = { bytes: Buffer; mimeType: string };

export class CombinedPdfError extends Error {
  constructor(readonly reason: "unsupported_type" | "unreadable_file") {
    super(reason);
    this.name = "CombinedPdfError";
  }
}

const A4_WIDTH = 595.28;
const A4_HEIGHT = 841.89;
const PAGE_MARGIN = 28;
const FIXED_DATE = new Date(Date.UTC(2000, 0, 1));

// ~290 dpi across A4, ~600 dpi on a card-sized subject: small print and
// security details stay legible.
export const MAX_IMAGE_EDGE_PX = 2400;
export const JPEG_QUALITY = 85;

/**
 * Re-encodes a stored JPEG/PNG for the export. The source bytes are only read.
 * `expectedFormat` guards against a file whose content is not what its stored
 * type claims: the signature is checked first, so no other decoder (SVG, TIFF,
 * HEIF, ...) ever parses applicant bytes. The pixel limit bounds memory.
 */
export type ImageProfile = { maxEdgePx: number; quality: number };
export const DEFAULT_IMAGE_PROFILE: ImageProfile = { maxEdgePx: MAX_IMAGE_EDGE_PX, quality: JPEG_QUALITY };

/** Progressively smaller profiles, tried only when the default result is above the export limit. */
export const REDUCED_IMAGE_PROFILES: readonly ImageProfile[] = [
  { maxEdgePx: 1800, quality: 75 },
  { maxEdgePx: 1400, quality: 65 },
];

export async function normalizeImage(bytes: Buffer, expectedFormat: "jpeg" | "png", profile: ImageProfile = DEFAULT_IMAGE_PROFILE): Promise<Buffer> {
  if (!hasImageSignature(bytes, expectedFormat)) {
    throw new CombinedPdfError("unreadable_file");
  }
  const input = sharp(bytes, { limitInputPixels: MAX_IMAGE_PIXELS });
  if ((await input.metadata()).format !== expectedFormat) {
    throw new CombinedPdfError("unreadable_file");
  }
  return input
    .rotate() // bake in EXIF orientation; the output has no EXIF
    .resize({ width: profile.maxEdgePx, height: profile.maxEdgePx, fit: "inside", withoutEnlargement: true })
    .flatten({ background: "#ffffff" })
    .toColourspace("srgb")
    .jpeg({ quality: profile.quality, chromaSubsampling: "4:4:4", mozjpeg: true })
    .toBuffer();
}

function addImagePage(pdf: PDFDocument, image: PDFImage): void {
  const scale = Math.min(1, (A4_WIDTH - 2 * PAGE_MARGIN) / image.width, (A4_HEIGHT - 2 * PAGE_MARGIN) / image.height);
  const width = image.width * scale;
  const height = image.height * scale;

  const page = pdf.addPage([A4_WIDTH, A4_HEIGHT]);
  page.drawImage(image, { x: (A4_WIDTH - width) / 2, y: (A4_HEIGHT - height) / 2, width, height });
}

async function appendSource(target: PDFDocument, source: PermitSourceFile, profile: ImageProfile): Promise<void> {
  try {
    if (source.mimeType === "application/pdf") {
      const input = await PDFDocument.load(source.bytes, { updateMetadata: false });
      const pages = await target.copyPages(input, input.getPageIndices());
      if (pages.length === 0) {
        throw new CombinedPdfError("unreadable_file");
      }
      for (const page of pages) {
        target.addPage(page);
      }
      return;
    }
    if (source.mimeType === "image/jpeg" || source.mimeType === "image/png") {
      const jpeg = await normalizeImage(source.bytes, source.mimeType === "image/png" ? "png" : "jpeg", profile);
      addImagePage(target, await target.embedJpg(jpeg));
      return;
    }
  } catch (err) {
    if (err instanceof CombinedPdfError) throw err;
    throw new CombinedPdfError("unreadable_file");
  }
  throw new CombinedPdfError("unsupported_type");
}

/**
 * Combines the files, in the order given, into one PDF. Throws
 * CombinedPdfError (a closed reason, never file content) when a file is of
 * an unsupported type, encrypted, damaged or empty.
 */
export async function combinePermitFilesToPdf(
  sources: PermitSourceFile[],
  options: { profile?: ImageProfile; objectStreams?: boolean } = {},
): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  pdf.setCreationDate(FIXED_DATE);
  pdf.setModificationDate(FIXED_DATE);
  pdf.setProducer("PowerPeople");
  pdf.setCreator("PowerPeople");
  pdf.setTitle("");
  pdf.setAuthor("");

  for (const source of sources) {
    await appendSource(pdf, source, options.profile ?? DEFAULT_IMAGE_PROFILE);
  }

  return Buffer.from(await pdf.save({ useObjectStreams: options.objectStreams ?? false, updateFieldAppearances: false }));
}

/**
 * The idempotency key of a combined export, in the place of the usual
 * single-file checksum. Derived from the two SOURCE hashes (and their
 * order), so it changes exactly when either side's content changes and is
 * independent of the PDF library's output.
 */
export function combinedEvidenceChecksum(frontSha256: string, backSha256: string): string {
  return createHash("sha256").update(`pp-combined-permit-v1\nfront:${frontSha256}\nback:${backSha256}`).digest("hex");
}
