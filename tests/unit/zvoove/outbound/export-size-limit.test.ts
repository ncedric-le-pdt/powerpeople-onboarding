import { describe, expect, test, vi } from "vitest";
import { randomBytes } from "node:crypto";
import sharp from "sharp";
import { PDFDocument, PDFName } from "pdf-lib";

vi.mock("server-only", () => ({}));

import { exceedsExportLimit, ZVOOVE_DOCUMENT_LIMIT_BYTES, ZVOOVE_EXPORT_MAX_BYTES } from "@/lib/zvoove/outbound/export-size-limit";
import { optimizeSingleFileForExport } from "@/lib/zvoove/outbound/export-optimize";
import { combinePermitFilesToPdf, REDUCED_IMAGE_PROFILES } from "@/lib/zvoove/outbound/combined-permit-pdf";

// Noise does not compress: a large, realistic "phone photo" without a real photo.
async function noisyJpeg(edge: number, quality = 100): Promise<Buffer> {
  return sharp(randomBytes(edge * edge * 3), { raw: { width: edge, height: edge, channels: 3 } })
    .jpeg({ quality, chromaSubsampling: "4:4:4" })
    .toBuffer();
}

async function pdfWithIncompressiblePayload(bytes: number): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage();
  // On the page itself, so copying the page into another PDF carries it along.
  page.node.set(PDFName.of("PPPayload"), pdf.context.register(pdf.context.stream(randomBytes(bytes))));
  return Buffer.from(await pdf.save());
}

describe("export size limit", () => {
  test("is strictly below zvoove's 10 MB, whichever way 10 MB is read", () => {
    expect(ZVOOVE_EXPORT_MAX_BYTES).toBeLessThan(ZVOOVE_DOCUMENT_LIMIT_BYTES);
    expect(ZVOOVE_EXPORT_MAX_BYTES).toBeLessThan(10 * 1024 * 1024);
  });

  test("boundary: the limit itself is allowed, one byte more is not", () => {
    expect(exceedsExportLimit(ZVOOVE_EXPORT_MAX_BYTES)).toBe(false);
    expect(exceedsExportLimit(ZVOOVE_EXPORT_MAX_BYTES + 1)).toBe(true);
    expect(exceedsExportLimit(ZVOOVE_DOCUMENT_LIMIT_BYTES)).toBe(true);
  });
});

describe("optimizeSingleFileForExport", () => {
  test("a JPEG above the limit is re-encoded to a smaller copy that fits, input untouched", async () => {
    const original = await noisyJpeg(4200);
    expect(original.length).toBeGreaterThan(ZVOOVE_EXPORT_MAX_BYTES);
    const copy = Buffer.from(original);

    const result = await optimizeSingleFileForExport(original, "image/jpeg");

    expect(result).not.toBeNull();
    expect(result!.mimeType).toBe("image/jpeg");
    expect(exceedsExportLimit(result!.bytes.length)).toBe(false);
    expect(original.equals(copy)).toBe(true);
  }, 60_000);

  test("garbage that claims to be an image is not optimizable (null), never sent", async () => {
    expect(await optimizeSingleFileForExport(Buffer.alloc(10_000_000, 1), "image/png")).toBeNull();
  });

  test("a PDF above the limit that cannot be shrunk losslessly is not optimizable (null)", async () => {
    const big = await pdfWithIncompressiblePayload(10_050_000);
    expect(big.length).toBeGreaterThan(ZVOOVE_EXPORT_MAX_BYTES);
    expect(await optimizeSingleFileForExport(big, "application/pdf")).toBeNull();
  }, 60_000);

  test("an encrypted or damaged PDF is not optimizable (null)", async () => {
    expect(await optimizeSingleFileForExport(Buffer.alloc(10_000_000, 7), "application/pdf")).toBeNull();
  });

  test("an unsupported type is not optimizable (null)", async () => {
    expect(await optimizeSingleFileForExport(Buffer.alloc(10_000_000), "application/zip")).toBeNull();
  });
});

describe("combinePermitFilesToPdf near the limit", () => {
  test("two ordinary phone photos combine to a PDF well below the limit", async () => {
    const photo = await noisyJpeg(1600, 90);
    const combined = await combinePermitFilesToPdf([
      { bytes: photo, mimeType: "image/jpeg" },
      { bytes: photo, mimeType: "image/jpeg" },
    ]);
    expect(exceedsExportLimit(combined.length)).toBe(false);
  }, 60_000);

  test("two huge noisy photos at the default profile are large; the reduced profiles are smaller and are what the export retries with", async () => {
    const photo = await noisyJpeg(4200);
    const sources = [
      { bytes: photo, mimeType: "image/jpeg" },
      { bytes: photo, mimeType: "image/jpeg" },
    ];
    const standard = await combinePermitFilesToPdf(sources);
    const reduced = await combinePermitFilesToPdf(sources, { profile: REDUCED_IMAGE_PROFILES[REDUCED_IMAGE_PROFILES.length - 1], objectStreams: true });
    expect(reduced.length).toBeLessThan(standard.length);
    expect(exceedsExportLimit(reduced.length)).toBe(false);
  }, 120_000);

  test("two PDFs that together exceed the limit stay above it: the export reports them too large", async () => {
    const a = await pdfWithIncompressiblePayload(5_100_000);
    const combined = await combinePermitFilesToPdf(
      [
        { bytes: a, mimeType: "application/pdf" },
        { bytes: a, mimeType: "application/pdf" },
      ],
      { objectStreams: true },
    );
    expect(exceedsExportLimit(combined.length)).toBe(true);
  }, 60_000);
});
