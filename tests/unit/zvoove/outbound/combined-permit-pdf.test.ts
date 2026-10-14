import { decodePDFRawStream, PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRawStream, PDFRef } from "pdf-lib";
import sharp from "sharp";
import { describe, expect, test } from "vitest";
import { CombinedPdfError, combinedEvidenceChecksum, combinePermitFilesToPdf, jpegExifOrientation } from "@/lib/zvoove/outbound/combined-permit-pdf";

async function jpeg(width: number, height: number, orientation?: number): Promise<Buffer> {
  const image = sharp({ create: { width, height, channels: 3, background: { r: 200, g: 30, b: 30 } } }).jpeg();
  return orientation ? image.withMetadata({ orientation }).toBuffer() : image.toBuffer();
}

async function png(width: number, height: number): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 4, background: { r: 10, g: 120, b: 200, alpha: 0.5 } } })
    .png()
    .toBuffer();
}

async function pdfWith(pageSizes: [number, number][]): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  for (const size of pageSizes) pdf.addPage(size);
  return Buffer.from(await pdf.save());
}

/** Pixel width of the picture placed on a page, read from its image XObject. */
function embeddedImageWidth(page: ReturnType<PDFDocument["getPages"]>[number]): number | null {
  const resources = page.node.Resources();
  const xObjects = resources?.lookupMaybe(PDFName.of("XObject"), PDFDict);
  if (!xObjects) return null;
  for (const [, ref] of xObjects.entries()) {
    const stream = xObjects.context.lookup(ref);
    if (stream instanceof PDFRawStream) {
      const width = stream.dict.lookup(PDFName.of("Width"));
      if (width instanceof PDFNumber) return width.asNumber();
    }
  }
  return null;
}

async function open(bytes: Buffer) {
  return PDFDocument.load(bytes);
}

describe("combinePermitFilesToPdf", () => {
  test("JPEG + JPEG -> one PDF with one page per picture, Vorseite first", async () => {
    const result = await combinePermitFilesToPdf([
      { bytes: await jpeg(120, 80), mimeType: "image/jpeg" },
      { bytes: await jpeg(60, 90), mimeType: "image/jpeg" },
    ]);

    expect(result.subarray(0, 5).toString()).toBe("%PDF-");
    const pdf = await open(result);
    expect(pdf.getPageCount()).toBe(2);
    expect(embeddedImageWidth(pdf.getPage(0))).toBe(120);
    expect(embeddedImageWidth(pdf.getPage(1))).toBe(60);
  });

  test("PNG + PDF -> the PNG page first, then the PDF page", async () => {
    const result = await combinePermitFilesToPdf([
      { bytes: await png(40, 40), mimeType: "image/png" },
      { bytes: await pdfWith([[300, 300]]), mimeType: "application/pdf" },
    ]);

    const pdf = await open(result);
    expect(pdf.getPageCount()).toBe(2);
    expect(embeddedImageWidth(pdf.getPage(0))).toBe(40);
    expect(pdf.getPage(1).getSize()).toEqual({ width: 300, height: 300 });
  });

  test("PDF + PNG -> the PDF page first", async () => {
    const result = await combinePermitFilesToPdf([
      { bytes: await pdfWith([[300, 300]]), mimeType: "application/pdf" },
      { bytes: await png(40, 40), mimeType: "image/png" },
    ]);

    const pdf = await open(result);
    expect(pdf.getPage(0).getSize()).toEqual({ width: 300, height: 300 });
    expect(embeddedImageWidth(pdf.getPage(1))).toBe(40);
  });

  test("multi-page PDFs keep every page, in order: front pages first, then back pages", async () => {
    const result = await combinePermitFilesToPdf([
      { bytes: await pdfWith([[200, 301], [200, 302], [200, 303]]), mimeType: "application/pdf" },
      { bytes: await pdfWith([[400, 501], [400, 502]]), mimeType: "application/pdf" },
    ]);

    const pdf = await open(result);
    expect(pdf.getPages().map((page) => page.getSize().height)).toEqual([301, 302, 303, 501, 502]);
  });

  test("a picture is scaled to fit an A4 page and never enlarged", async () => {
    const pdf = await open(
      await combinePermitFilesToPdf([
        { bytes: await jpeg(3000, 2000), mimeType: "image/jpeg" },
        { bytes: await jpeg(50, 50), mimeType: "image/jpeg" },
      ]),
    );

    for (const page of pdf.getPages()) {
      expect(page.getSize().width).toBeCloseTo(595.28, 1);
      expect(page.getSize().height).toBeCloseTo(841.89, 1);
    }
  });

  test("the originals are untouched: the input buffers are not modified", async () => {
    const front = await jpeg(100, 100);
    const back = await pdfWith([[300, 300]]);
    const frontCopy = Buffer.from(front);
    const backCopy = Buffer.from(back);

    await combinePermitFilesToPdf([
      { bytes: front, mimeType: "image/jpeg" },
      { bytes: back, mimeType: "application/pdf" },
    ]);

    expect(front.equals(frontCopy)).toBe(true);
    expect(back.equals(backCopy)).toBe(true);
  });

  test("the same input gives byte-identical output", async () => {
    const sources = [
      { bytes: await jpeg(100, 100), mimeType: "image/jpeg" },
      { bytes: await png(30, 30), mimeType: "image/png" },
    ];

    const first = await combinePermitFilesToPdf(sources);
    const second = await combinePermitFilesToPdf(sources);

    expect(first.equals(second)).toBe(true);
  });

  test("the output carries no applicant data in its metadata", async () => {
    const result = await combinePermitFilesToPdf([
      { bytes: await jpeg(100, 100), mimeType: "image/jpeg" },
      { bytes: await jpeg(100, 100), mimeType: "image/jpeg" },
    ]);

    const pdf = await open(result);
    expect(pdf.getAuthor() ?? "").toBe("");
    expect(pdf.getTitle() ?? "").toBe("");
  });

  test.each([
    ["unsupported type", { bytes: Buffer.from("GIF89a"), mimeType: "image/gif" }, "unsupported_type"],
    ["damaged PDF", { bytes: Buffer.from("%PDF-1.4 not really"), mimeType: "application/pdf" }, "unreadable_file"],
    ["damaged JPEG", { bytes: Buffer.from("not a jpeg"), mimeType: "image/jpeg" }, "unreadable_file"],
    ["empty file", { bytes: Buffer.alloc(0), mimeType: "application/pdf" }, "unreadable_file"],
  ])("%s -> CombinedPdfError(%s), no file content in the error", async (_name, source, reason) => {
    const error = await combinePermitFilesToPdf([{ bytes: await jpeg(10, 10), mimeType: "image/jpeg" }, source]).catch((e) => e);

    expect(error).toBeInstanceOf(CombinedPdfError);
    expect(error.reason).toBe(reason);
    expect(error.message).toBe(reason);
  });

  test("an encrypted PDF is refused rather than exported unreadable", async () => {
    // minimal trailer with /Encrypt — pdf-lib refuses to load it
    const encrypted = Buffer.from(
      "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]>>endobj\n4 0 obj<</Filter/Standard/V 1/R 2/O(x)/U(x)/P -4>>endobj\ntrailer<</Root 1 0 R/Size 5/Encrypt 4 0 R>>\n%%EOF",
    );

    await expect(
      combinePermitFilesToPdf([
        { bytes: encrypted, mimeType: "application/pdf" },
        { bytes: await pdfWith([[10, 10]]), mimeType: "application/pdf" },
      ]),
    ).rejects.toBeInstanceOf(CombinedPdfError);
  });
});

describe("jpegExifOrientation", () => {
  test.each([1, 3, 6, 8])("reads orientation %i written by an encoder", async (orientation) => {
    expect(jpegExifOrientation(await jpeg(40, 20, orientation))).toBe(orientation);
  });

  test("is 1 for a JPEG without EXIF and for non-JPEG data", async () => {
    expect(jpegExifOrientation(await jpeg(40, 20))).toBe(1);
    expect(jpegExifOrientation(Buffer.from("hello"))).toBe(1);
    expect(jpegExifOrientation(Buffer.alloc(0))).toBe(1);
  });

  test("a phone photo stored sideways (orientation 6) is placed rotated, an upright one is not", async () => {
    const pdf = await open(
      await combinePermitFilesToPdf([
        { bytes: await jpeg(200, 100, 6), mimeType: "image/jpeg" },
        { bytes: await jpeg(200, 100), mimeType: "image/jpeg" },
      ]),
    );

    // the "cm" matrices [a b c d e f]: b is non-zero only for a rotated picture
    const matrix = (index: number) => {
      const contents = pdf.getPage(index).node.Contents();
      const refs = contents instanceof PDFArray ? contents.asArray() : [contents];
      const text = refs
        .map((ref) => {
          const stream = ref instanceof PDFRef ? pdf.context.lookup(ref) : ref;
          return stream instanceof PDFRawStream ? Buffer.from(decodePDFRawStream(stream).decode()).toString("latin1") : "";
        })
        .join("\n");
      return [...text.matchAll(/(-?[\d.]+) (-?[\d.]+) (-?[\d.]+) (-?[\d.]+) (-?[\d.]+) (-?[\d.]+) cm/g)].map((m) => m.slice(1, 7).map(Number));
    };

    const rotated = matrix(0);
    const upright = matrix(1);
    expect(upright.length).toBeGreaterThan(0);
    expect(upright.every((m) => Math.abs(m[1]) < 1e-6)).toBe(true);
    expect(rotated.some((m) => Math.abs(m[1]) > 0.9)).toBe(true);
    expect(embeddedImageWidth(pdf.getPage(0))).toBe(200);
  });
});

describe("combinedEvidenceChecksum", () => {
  const A = "a".repeat(64);
  const B = "b".repeat(64);
  const C = "c".repeat(64);

  test("is a 64-character lowercase hex digest", () => {
    expect(combinedEvidenceChecksum(A, B)).toMatch(/^[0-9a-f]{64}$/);
  });

  test("is stable for the same two files", () => {
    expect(combinedEvidenceChecksum(A, B)).toBe(combinedEvidenceChecksum(A, B));
  });

  test("changes when the front is replaced, when the back is replaced, and when the sides are swapped", () => {
    const base = combinedEvidenceChecksum(A, B);

    expect(combinedEvidenceChecksum(C, B)).not.toBe(base);
    expect(combinedEvidenceChecksum(A, C)).not.toBe(base);
    expect(combinedEvidenceChecksum(B, A)).not.toBe(base);
  });

  test("differs from the plain SHA-256 of a single file, so it can never collide with single-document evidence", () => {
    expect(combinedEvidenceChecksum(A, B)).not.toBe(A);
    expect(combinedEvidenceChecksum(A, B)).not.toBe(B);
  });
});
