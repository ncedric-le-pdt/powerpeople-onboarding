import { PDFDocument } from "pdf-lib";
import { normalizeImage, REDUCED_IMAGE_PROFILES } from "./combined-permit-pdf";
import { exceedsExportLimit } from "./export-size-limit";

// Making a document fit the zvoove size limit, for the copy that is SENT only.
// The stored original is never touched: these functions take bytes and return
// new bytes. They run only for a file that is above the limit, so a file that
// fits is sent exactly as stored.
//
//   JPEG / PNG  re-encoded as JPEG (upright, no metadata), at progressively
//               smaller size and quality until it fits
//   PDF         saved again with compressed object streams (lossless for the
//               page content); nothing is downsampled
//
// null means "could not be made to fit" (or the file is unreadable): the
// caller reports the document as too large and uploads nothing.

export type OptimizedForExport = { bytes: Buffer; mimeType: string };

export async function optimizeSingleFileForExport(bytes: Buffer, mimeType: string): Promise<OptimizedForExport | null> {
  try {
    if (mimeType === "image/jpeg" || mimeType === "image/png") {
      const format = mimeType === "image/png" ? "png" : "jpeg";
      for (const profile of [undefined, ...REDUCED_IMAGE_PROFILES]) {
        const candidate = await normalizeImage(bytes, format, profile);
        if (!exceedsExportLimit(candidate.length)) {
          return { bytes: candidate, mimeType: "image/jpeg" };
        }
      }
      return null;
    }
    if (mimeType === "application/pdf") {
      const input = await PDFDocument.load(bytes, { updateMetadata: false });
      const candidate = Buffer.from(await input.save({ useObjectStreams: true, updateFieldAppearances: false }));
      return candidate.length < bytes.length && !exceedsExportLimit(candidate.length) ? { bytes: candidate, mimeType } : null;
    }
  } catch {
    return null;
  }
  return null;
}
