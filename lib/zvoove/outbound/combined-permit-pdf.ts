import { createHash } from "node:crypto";
import { degrees, PDFDocument, type PDFImage } from "pdf-lib";

// Front + back of a permit document -> ONE PDF (Vorseite first).
//
// Pure: bytes in, bytes out. No Storage, no Zvoove, no logging of content.
// The originals are never touched — the caller hands over the stored bytes.
//
//   PDF   every page is copied, in order (multi-page PDFs stay complete)
//   JPEG  one A4 page, picture scaled to fit and centered; EXIF rotation
//         (phone photos) is applied
//   PNG   one A4 page, same layout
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

/** EXIF orientation (1-8) of a JPEG, 1 when absent or unreadable. */
export function jpegExifOrientation(bytes: Uint8Array): number {
  try {
    if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return 1;
    let offset = 2;
    while (offset + 4 < bytes.length) {
      if (bytes[offset] !== 0xff) return 1;
      const marker = bytes[offset + 1];
      if (marker === 0xda || marker === 0xd9) return 1;
      const length = (bytes[offset + 2] << 8) | bytes[offset + 3];
      if (marker === 0xe1) {
        const start = offset + 4;
        const isExif = String.fromCharCode(bytes[start], bytes[start + 1], bytes[start + 2], bytes[start + 3]) === "Exif";
        if (!isExif) return 1;
        const tiff = start + 6;
        const little = bytes[tiff] === 0x49;
        const read16 = (position: number) =>
          little ? bytes[position] | (bytes[position + 1] << 8) : (bytes[position] << 8) | bytes[position + 1];
        const read32 = (position: number) =>
          little
            ? (bytes[position] | (bytes[position + 1] << 8) | (bytes[position + 2] << 16) | (bytes[position + 3] << 24)) >>> 0
            : ((bytes[position] << 24) | (bytes[position + 1] << 16) | (bytes[position + 2] << 8) | bytes[position + 3]) >>> 0;
        const ifd = tiff + read32(tiff + 4);
        const entries = read16(ifd);
        for (let index = 0; index < entries; index += 1) {
          const entry = ifd + 2 + index * 12;
          if (read16(entry) === 0x0112) {
            const value = read16(entry + 8);
            return value >= 1 && value <= 8 ? value : 1;
          }
        }
        return 1;
      }
      offset += 2 + length;
    }
  } catch {
    // an unreadable EXIF block only means "no rotation"
  }
  return 1;
}

/** Clockwise rotation (degrees) that makes an EXIF-oriented picture upright. */
function clockwiseRotationFor(orientation: number): 0 | 90 | 180 | 270 {
  if (orientation === 3 || orientation === 4) return 180;
  if (orientation === 5 || orientation === 6) return 90;
  if (orientation === 7 || orientation === 8) return 270;
  return 0;
}

function addImagePage(pdf: PDFDocument, image: PDFImage, clockwise: 0 | 90 | 180 | 270): void {
  const sideways = clockwise === 90 || clockwise === 270;
  const visibleWidth = sideways ? image.height : image.width;
  const visibleHeight = sideways ? image.width : image.height;
  const scale = Math.min(1, (A4_WIDTH - 2 * PAGE_MARGIN) / visibleWidth, (A4_HEIGHT - 2 * PAGE_MARGIN) / visibleHeight);
  const width = image.width * scale;
  const height = image.height * scale;

  const page = pdf.addPage([A4_WIDTH, A4_HEIGHT]);

  // pdf-lib rotates counter-clockwise around the draw origin (the image's
  // bottom-left corner), so the origin is chosen such that the rotated
  // picture is centered on the page.
  const angle = (-clockwise * Math.PI) / 180;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const x = A4_WIDTH / 2 - ((width / 2) * cos - (height / 2) * sin);
  const y = A4_HEIGHT / 2 - ((width / 2) * sin + (height / 2) * cos);

  page.drawImage(image, { x, y, width, height, rotate: degrees(-clockwise) });
}

async function appendSource(target: PDFDocument, source: PermitSourceFile): Promise<void> {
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
    if (source.mimeType === "image/jpeg") {
      const image = await target.embedJpg(source.bytes);
      addImagePage(target, image, clockwiseRotationFor(jpegExifOrientation(source.bytes)));
      return;
    }
    if (source.mimeType === "image/png") {
      addImagePage(target, await target.embedPng(source.bytes), 0);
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
export async function combinePermitFilesToPdf(sources: PermitSourceFile[]): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  pdf.setCreationDate(FIXED_DATE);
  pdf.setModificationDate(FIXED_DATE);
  pdf.setProducer("PowerPeople");
  pdf.setCreator("PowerPeople");
  pdf.setTitle("");
  pdf.setAuthor("");

  for (const source of sources) {
    await appendSource(pdf, source);
  }

  return Buffer.from(await pdf.save({ useObjectStreams: false, updateFieldAppearances: false }));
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
