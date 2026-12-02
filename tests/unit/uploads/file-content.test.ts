// @vitest-environment node
import { deflateSync } from "node:zlib";
import { PDFDocument } from "pdf-lib";
import sharp from "sharp";
import { describe, expect, test } from "vitest";
import { inspectUploadContent, MAX_IMAGE_PIXELS } from "@/lib/uploads/file-content";
import { tinyPngFixture } from "../../helpers/storage";

const base = (width = 32, height = 24) =>
  sharp({ create: { width, height, channels: 3, background: { r: 120, g: 40, b: 40 } } });

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  // The CRC is not checked by the inspection.
  return Buffer.concat([length, Buffer.from(type, "latin1"), data, Buffer.alloc(4)]);
}

/** A tiny PNG whose header claims the given size (a decompression bomb's shape). */
function pngClaiming(width: number, height: number): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 0, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(Buffer.alloc(16))),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Overwrites the dimensions in a real JPEG's frame header. */
async function jpegClaiming(width: number, height: number): Promise<Buffer> {
  const bytes = Buffer.from(await base().jpeg().toBuffer());
  const frame = bytes.indexOf(Buffer.from([0xff, 0xc0]));
  bytes.writeUInt16BE(height, frame + 5);
  bytes.writeUInt16BE(width, frame + 7);
  return bytes;
}

describe("legitimate files are accepted", () => {
  test.each([
    ["baseline JPEG", () => base().jpeg().toBuffer()],
    ["progressive JPEG", () => base().jpeg({ progressive: true }).toBuffer()],
    ["mozjpeg", () => base().jpeg({ mozjpeg: true }).toBuffer()],
    ["greyscale JPEG", () => base().grayscale().jpeg().toBuffer()],
    ["CMYK JPEG", () => base().toColourspace("cmyk").jpeg().toBuffer()],
    ["JPEG with EXIF and an ICC profile", () => base().withMetadata({ orientation: 6 }).jpeg().toBuffer()],
    // Phones append previews and depth maps after the end-of-image marker.
    ["JPEG with trailing data", async () => Buffer.concat([await base().jpeg().toBuffer(), Buffer.alloc(4096, 7)])],
    ["large phone photo (48 MP)", () => jpegClaiming(8064, 6048)],
  ])("%s", async (_name, make) => {
    expect(inspectUploadContent(await make(), "image/jpeg")).toEqual({ ok: true });
  });

  test.each([
    ["PNG", () => base().png().toBuffer()],
    ["interlaced PNG", () => base().png({ progressive: true }).toBuffer()],
    ["palette PNG", () => base().png({ palette: true }).toBuffer()],
    ["transparent PNG", () => sharp({ create: { width: 4, height: 4, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).png().toBuffer()],
    ["the one-pixel test fixture", async () => Buffer.from(tinyPngFixture().bytes)],
    ["A4 scan at 600 dpi", async () => pngClaiming(4960, 7016)],
  ])("%s", async (_name, make) => {
    expect(inspectUploadContent(await make(), "image/png")).toEqual({ ok: true });
  });

  test.each([true, false])("a generated PDF (object streams: %s)", async (useObjectStreams) => {
    const pdf = await PDFDocument.create();
    pdf.addPage();
    expect(inspectUploadContent(await pdf.save({ useObjectStreams }), "application/pdf")).toEqual({ ok: true });
  });

  test.each([
    ["with a byte-order mark and blank lines first", "ï»¿\r\n%PDF-1.7\n%%EOF"],
    ["with data after the end marker", `%PDF-1.4\n%%EOF\n${"x".repeat(5000)}`],
    // Encrypted bank and insurance letters are ordinary uploads.
    ["that is encrypted", "%PDF-1.6\ntrailer<</Encrypt 4 0 R>>\n%%EOF"],
  ])("a PDF %s", (_name, text) => {
    expect(inspectUploadContent(Buffer.from(text, "latin1"), "application/pdf")).toEqual({ ok: true });
  });
});

describe("content that is not what it claims", () => {
  const impostors: [string, Buffer][] = [
    ["empty file", Buffer.alloc(0)],
    ["Windows executable", Buffer.from("MZ\u0090\u0000\u0003", "latin1")],
    ["Linux executable", Buffer.from("\u007fELF\u0002\u0001\u0001", "latin1")],
    ["shell script", Buffer.from("#!/bin/sh\nrm -rf /\n")],
    ["HTML page", Buffer.from("<!doctype html><script>alert(1)</script>")],
    ["SVG", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>')],
    ["ZIP archive", Buffer.from("PK\u0003\u0004rest", "latin1")],
    ["GIF", Buffer.from("GIF89a")],
    ["TIFF", Buffer.from("II*\u0000", "latin1")],
    ["HEIC", Buffer.from("\u0000\u0000\u0000\u0018ftypheic", "latin1")],
    ["PDF header buried behind other content", Buffer.from("MZ junk %PDF-1.4\n%%EOF")],
    ["PDF header beyond the first kilobyte", Buffer.from(`${" ".repeat(2000)}%PDF-1.4\n%%EOF`)],
  ];

  describe.each(["application/pdf", "image/jpeg", "image/png"])("declared as %s", (mimeType) => {
    test.each(impostors)("%s is refused", (_name, bytes) => {
      expect(inspectUploadContent(bytes, mimeType)).toEqual({ ok: false, reason: "type_mismatch" });
    });
  });

  test("a real PNG declared as JPEG, and the reverse, are refused", async () => {
    expect(inspectUploadContent(await base().png().toBuffer(), "image/jpeg")).toEqual({ ok: false, reason: "type_mismatch" });
    expect(inspectUploadContent(await base().jpeg().toBuffer(), "image/png")).toEqual({ ok: false, reason: "type_mismatch" });
  });

  test("a type the application does not accept is refused", async () => {
    expect(inspectUploadContent(Buffer.from("<svg/>"), "image/svg+xml")).toEqual({ ok: false, reason: "type_mismatch" });
  });
});

describe("malformed files", () => {
  test.each([
    ["PDF without an end marker", "application/pdf", Buffer.from("%PDF-1.7\n1 0 obj")],
    ["JPEG signature only", "image/jpeg", Buffer.from([0xff, 0xd8, 0xff])],
    ["JPEG signature then script", "image/jpeg", Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from("<script>")])],
    ["JPEG with a segment longer than the file", "image/jpeg", Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xff, 0, 0])],
    ["JPEG with a zero-length segment", "image/jpeg", Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0])],
    ["JPEG with a scan but no frame header", "image/jpeg", Buffer.from([0xff, 0xd8, 0xff, 0xda, 0, 2, 1, 2, 0xff, 0xd9])],
    ["PNG signature only", "image/png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
    ["PNG of width zero", "image/png", pngClaiming(0, 10)],
    [
      "PNG that does not start with IHDR",
      "image/png",
      Buffer.concat([pngClaiming(1, 1).subarray(0, 8), pngChunk("IEND", Buffer.alloc(0))]),
    ],
    [
      "PNG with a chunk longer than the file",
      "image/png",
      Buffer.concat([pngClaiming(1, 1).subarray(0, 33), Buffer.from([0x7f, 0xff, 0xff, 0xff]), Buffer.from("IDAT0000")]),
    ],
  ])("%s", (_name, mimeType, bytes) => {
    expect(inspectUploadContent(bytes, mimeType)).toEqual({ ok: false, reason: "damaged" });
  });

  test.each([
    ["image/jpeg", () => base(400, 300).jpeg().toBuffer()],
    ["image/png", () => base(400, 300).png().toBuffer()],
  ])("a %s cut off halfway", async (mimeType, make) => {
    const bytes = await make();
    expect(inspectUploadContent(bytes.subarray(0, Math.floor(bytes.length / 2)), mimeType)).toEqual({ ok: false, reason: "damaged" });
  });

  test("random bytes behind each signature never throw", () => {
    const signatures: [string, number[]][] = [
      ["image/jpeg", [0xff, 0xd8, 0xff]],
      ["image/png", [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]],
      ["application/pdf", [0x25, 0x50, 0x44, 0x46, 0x2d]],
    ];
    let state = 12345;
    const next = () => (state = (state * 1103515245 + 12345) % 2147483648) % 256;
    for (const [mimeType, signature] of signatures) {
      for (let run = 0; run < 500; run += 1) {
        const bytes = Uint8Array.from([...signature, ...Array.from({ length: run % 97 }, next)]);
        expect(() => inspectUploadContent(bytes, mimeType)).not.toThrow();
      }
    }
  });
});

describe("image resource limits", () => {
  test.each([
    ["too many pixels", 12_000, 12_000],
    ["one edge too long", 40_000, 100],
  ])("PNG: %s", (_name, width, height) => {
    expect(inspectUploadContent(pngClaiming(width, height), "image/png")).toEqual({ ok: false, reason: "image_too_large" });
  });

  test("JPEG: too many pixels", async () => {
    expect(inspectUploadContent(await jpegClaiming(20_000, 20_000), "image/jpeg")).toEqual({ ok: false, reason: "image_too_large" });
  });

  test("the limit itself is accepted", () => {
    expect(inspectUploadContent(pngClaiming(12_000, MAX_IMAGE_PIXELS / 12_000), "image/png")).toEqual({ ok: true });
  });
});
