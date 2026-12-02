import { PDFDict, PDFDocument, PDFName, PDFNumber, PDFRawStream } from "pdf-lib";
import sharp from "sharp";
import { describe, expect, test } from "vitest";
import { CombinedPdfError, combinedEvidenceChecksum, combinePermitFilesToPdf, MAX_IMAGE_EDGE_PX } from "@/lib/zvoove/outbound/combined-permit-pdf";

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

  // Stored before uploads were content-checked: the image library must never be
  // handed anything but the declared format.
  test.each([
    ["SVG", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>')],
    ["GIF", Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64")],
  ])("%s declared as PNG or JPEG is refused", async (_name, bytes) => {
    for (const mimeType of ["image/png", "image/jpeg"]) {
      const error = await combinePermitFilesToPdf([{ bytes, mimeType }]).catch((e) => e);
      expect(error).toBeInstanceOf(CombinedPdfError);
      expect(error.reason).toBe("unreadable_file");
    }
  });

  test("a picture above the pixel limit is refused rather than decoded", async () => {
    const huge = await sharp({ create: { width: 12_000, height: 10_100, channels: 3, background: "#fff" }, limitInputPixels: false })
      .png()
      .toBuffer();

    await expect(combinePermitFilesToPdf([{ bytes: huge, mimeType: "image/png" }])).rejects.toBeInstanceOf(CombinedPdfError);
  }, 60_000);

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

/** The embedded picture of a page, decoded back to pixels (the PDF carries it as a JPEG stream). */
async function embeddedImage(page: ReturnType<PDFDocument["getPages"]>[number]) {
  const xObjects = page.node.Resources()?.lookupMaybe(PDFName.of("XObject"), PDFDict);
  for (const [, ref] of xObjects?.entries() ?? []) {
    const stream = xObjects!.context.lookup(ref);
    if (stream instanceof PDFRawStream) {
      const bytes = Buffer.from(stream.contents);
      const { data, info } = await sharp(bytes).raw().toBuffer({ resolveWithObject: true });
      return { jpeg: bytes, data, info, pixel: (x: number, y: number) => Array.from(data.subarray((y * info.width + x) * info.channels, (y * info.width + x) * info.channels + 3)) };
    }
  }
  throw new Error("no embedded image");
}

/** Left half red, right half blue; stored sideways when `orientation` says so. */
async function halves(width: number, height: number, orientation?: number): Promise<Buffer> {
  const left = await sharp({ create: { width: width / 2, height, channels: 3, background: { r: 255, g: 0, b: 0 } } }).png().toBuffer();
  const right = await sharp({ create: { width: width / 2, height, channels: 3, background: { r: 0, g: 0, b: 255 } } }).png().toBuffer();
  const image = sharp({ create: { width, height, channels: 3, background: "#000" } })
    .composite([{ input: left, left: 0, top: 0 }, { input: right, left: width / 2, top: 0 }])
    .jpeg({ quality: 95, chromaSubsampling: "4:4:4" });
  return orientation ? image.withMetadata({ orientation }).toBuffer() : image.toBuffer();
}

const isRed = ([r, g, b]: number[]) => r > 200 && g < 60 && b < 60;
const isBlue = ([r, g, b]: number[]) => b > 200 && r < 60 && g < 60;

describe("image normalization for the export", () => {
  test.each([
    // [EXIF orientation, expected size, which colour is at the top-left of the upright picture]
    [undefined, { width: 200, height: 100 }, "red"],
    [1, { width: 200, height: 100 }, "red"],
    [3, { width: 200, height: 100 }, "blue"],
    [6, { width: 100, height: 200 }, "red"],
    [8, { width: 100, height: 200 }, "blue"],
  ] as const)("EXIF orientation %s is baked into the pixels: upright, no distortion", async (orientation, size, topLeft) => {
    const pdf = await open(
      await combinePermitFilesToPdf([
        { bytes: await halves(200, 100, orientation), mimeType: "image/jpeg" },
        { bytes: await halves(200, 100), mimeType: "image/jpeg" },
      ]),
    );

    const image = await embeddedImage(pdf.getPage(0));
    expect(image.info).toMatchObject(size);
    // sideways pictures (6, 8) are split top/bottom after rotation, the others left/right
    const first = image.pixel(2, 2);
    expect(topLeft === "red" ? isRed(first) : isBlue(first)).toBe(true);
    const last = image.pixel(image.info.width - 3, image.info.height - 3);
    expect(topLeft === "red" ? isBlue(last) : isRed(last)).toBe(true);
    // the page itself is never rotated any more
    expect(pdf.getPage(0).getRotation().angle).toBe(0);
  });

  test("a large picture is capped at the maximum edge, aspect ratio kept; a small one is not enlarged", async () => {
    const pdf = await open(
      await combinePermitFilesToPdf([
        { bytes: await jpeg(6000, 4000), mimeType: "image/jpeg" },
        { bytes: await jpeg(3000, 9000), mimeType: "image/jpeg" },
        { bytes: await jpeg(50, 50), mimeType: "image/jpeg" },
      ]),
    );

    expect(MAX_IMAGE_EDGE_PX).toBe(2400);
    const [landscape, portrait, small] = await Promise.all([0, 1, 2].map((index) => embeddedImage(pdf.getPage(index))));
    expect(landscape.info).toMatchObject({ width: 2400, height: 1600 });
    expect(portrait.info).toMatchObject({ width: 800, height: 2400 });
    expect(small.info).toMatchObject({ width: 50, height: 50 });
  });

  test("a PNG is exported as an sRGB JPEG, and transparency becomes white", async () => {
    const transparent = await sharp({ create: { width: 40, height: 40, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
      .png()
      .toBuffer();
    const pdf = await open(
      await combinePermitFilesToPdf([
        { bytes: transparent, mimeType: "image/png" },
        { bytes: await png(40, 40), mimeType: "image/png" },
      ]),
    );

    const image = await embeddedImage(pdf.getPage(0));
    expect(image.jpeg.subarray(0, 2).toString("hex")).toBe("ffd8");
    expect(image.info.channels).toBe(3);
    expect(image.pixel(20, 20).every((channel) => channel > 250)).toBe(true);
  });

  test("a CMYK JPEG is converted to sRGB", async () => {
    const cmyk = await sharp({ create: { width: 40, height: 40, channels: 3, background: { r: 200, g: 30, b: 30 } } })
      .toColourspace("cmyk")
      .jpeg()
      .toBuffer();
    expect((await sharp(cmyk).metadata()).channels).toBe(4);

    const pdf = await open(
      await combinePermitFilesToPdf([
        { bytes: cmyk, mimeType: "image/jpeg" },
        { bytes: await jpeg(40, 40), mimeType: "image/jpeg" },
      ]),
    );

    const image = await embeddedImage(pdf.getPage(0));
    expect(image.info.channels).toBe(3);
    const [r, g, b] = image.pixel(20, 20);
    expect(r).toBeGreaterThan(150);
    expect(g).toBeLessThan(90);
    expect(b).toBeLessThan(90);
  });

  test("no EXIF, GPS, XMP or ICC data survives: not in the embedded picture, not anywhere in the PDF", async () => {
    const tagged = await sharp(await jpeg(300, 200))
      .withExif({ IFD0: { ImageDescription: "SECRET-DESCRIPTION", Copyright: "SECRET-OWNER" }, IFD3: { GPSLatitudeRef: "N", GPSLatitude: "52/1 31/1 12/1" } })
      .withIccProfile("srgb")
      .toBuffer();
    const sourceMetadata = await sharp(tagged).metadata();
    expect(sourceMetadata.exif).toBeDefined();
    expect(sourceMetadata.icc).toBeDefined();
    expect(tagged.includes("SECRET-DESCRIPTION")).toBe(true);

    const result = await combinePermitFilesToPdf([
      { bytes: tagged, mimeType: "image/jpeg" },
      { bytes: tagged, mimeType: "image/jpeg" },
    ]);

    const text = result.toString("latin1");
    expect(text).not.toContain("SECRET-");
    expect(text).not.toContain("Exif");
    expect(text).not.toContain("GPS");
    const metadata = await sharp((await embeddedImage((await open(result)).getPage(0))).jpeg).metadata();
    expect(metadata.exif).toBeUndefined();
    expect(metadata.icc).toBeUndefined();
    expect(metadata.xmp).toBeUndefined();
  });

  test("even a small JPEG is re-encoded, never passed through because it is already small", async () => {
    const small = await sharp(await jpeg(64, 64))
      .withExif({ IFD0: { Copyright: "SECRET-OWNER" } })
      .toBuffer();
    expect(small.length).toBeLessThan(5_000);

    const result = await combinePermitFilesToPdf([
      { bytes: small, mimeType: "image/jpeg" },
      { bytes: small, mimeType: "image/jpeg" },
    ]);

    expect(result.toString("latin1")).not.toContain("SECRET-OWNER");
  });

  test("oversized phone-style photos shrink to a small export, the originals stay untouched", { timeout: 60_000 }, async () => {
    // gradient + sensor-like noise: incompressible enough to be a multi-MiB 12 MP photo
    const width = 4032;
    const height = 3024;
    const raw = Buffer.alloc(width * height * 3);
    for (let i = 0; i < raw.length; i += 1) {
      const pixel = (i / 3) | 0;
      raw[i] = Math.max(0, Math.min(255, 120 + ((pixel % width) / width) * 80 + (Math.random() + Math.random() + Math.random() - 1.5) * 36));
    }
    const photo = await sharp(raw, { raw: { width, height, channels: 3 } }).jpeg({ quality: 92 }).toBuffer();
    expect(photo.length).toBeGreaterThan(3 * 1024 * 1024);
    const before = Buffer.from(photo);

    const result = await combinePermitFilesToPdf([
      { bytes: photo, mimeType: "image/jpeg" },
      { bytes: photo, mimeType: "image/jpeg" },
    ]);

    expect(result.length).toBeLessThan(3 * 1024 * 1024);
    expect(result.length).toBeLessThan((2 * photo.length) / 2);
    expect(photo.equals(before)).toBe(true);
  });

  test("a PDF source is copied unchanged: its pages and sizes survive", async () => {
    const source = await pdfWith([[321, 456]]);
    const result = await combinePermitFilesToPdf([
      { bytes: source, mimeType: "application/pdf" },
      { bytes: await jpeg(50, 50), mimeType: "image/jpeg" },
    ]);

    expect((await open(result)).getPage(0).getSize()).toEqual({ width: 321, height: 456 });
  });

  test.each([
    ["an SVG labelled image/png", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>'), "image/png"],
    ["a PNG labelled image/jpeg", Buffer.alloc(0), "image/jpeg"],
  ])("%s fails closed", async (_name, bytes, mimeType) => {
    const input = bytes.length === 0 ? await png(10, 10) : bytes;
    const error = await combinePermitFilesToPdf([
      { bytes: await jpeg(10, 10), mimeType: "image/jpeg" },
      { bytes: input, mimeType },
    ]).catch((e) => e);

    expect(error).toBeInstanceOf(CombinedPdfError);
    expect(error.reason).toBe("unreadable_file");
  });

  test("a truncated JPEG fails closed instead of exporting a half picture", async () => {
    const full = await jpeg(400, 400);
    const error = await combinePermitFilesToPdf([
      { bytes: full.subarray(0, Math.floor(full.length / 2)), mimeType: "image/jpeg" },
      { bytes: full, mimeType: "image/jpeg" },
    ]).catch((e) => e);

    expect(error).toBeInstanceOf(CombinedPdfError);
    expect(error.reason).toBe("unreadable_file");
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
