// @vitest-environment node
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PDFDocument } from "pdf-lib";
import sharp from "sharp";
import { afterAll, describe, expect, test } from "vitest";
import { inspectUploadContent } from "@/lib/uploads/file-content";

// Files as real devices and programs write them. The structural check must
// accept all of these: a legitimate applicant is never turned away by it.

const canvas = (width = 640, height = 480, channels: 3 | 4 = 3) => sharp({ create: { width, height, channels, background: "#8899aa" } });
const accepted = (bytes: Uint8Array, mimeType: string) => expect(inspectUploadContent(bytes, mimeType)).toEqual({ ok: true });

describe("pictures from phones and scanners", () => {
  test.each([
    ["baseline JPEG, 4:2:0", () => canvas().jpeg({ chromaSubsampling: "4:2:0" })],
    ["baseline JPEG, 4:4:4", () => canvas().jpeg({ chromaSubsampling: "4:4:4" })],
    ["progressive JPEG", () => canvas().jpeg({ progressive: true })],
    ["optimised mozjpeg JPEG", () => canvas().jpeg({ mozjpeg: true })],
    ["greyscale JPEG (black-and-white scanner)", () => canvas().greyscale().jpeg()],
    ["CMYK JPEG", () => canvas().toColourspace("cmyk").jpeg()],
    ["JPEG with EXIF orientation and metadata", () => canvas().withMetadata({ orientation: 6, density: 300 }).jpeg()],
    ["JPEG with an ICC profile", () => canvas().withMetadata({ icc: "p3" }).jpeg()],
  ])("%s", async (_name, make) => accepted(await make().toBuffer(), "image/jpeg"));

  test("JPEG with a second picture appended (phone multi-picture / depth map)", async () => {
    const main = await canvas().withMetadata({ orientation: 6 }).jpeg().toBuffer();
    const preview = await canvas(160, 120).jpeg().toBuffer();
    accepted(Buffer.concat([main, preview, Buffer.alloc(32)]), "image/jpeg");
  });

  test.each([
    ["8-bit RGB PNG", () => canvas().png()],
    ["interlaced PNG", () => canvas().png({ progressive: true })],
    ["palette PNG (screenshot)", () => canvas().png({ palette: true })],
    ["PNG with alpha", () => canvas(640, 480, 4).png()],
    ["greyscale PNG (scanner)", () => canvas().greyscale().png()],
    ["16-bit PNG", () => canvas().toColourspace("rgb16").png()],
    ["PNG with density and EXIF chunks", () => canvas().withMetadata({ orientation: 3, density: 300 }).png()],
  ])("%s", async (_name, make) => accepted(await make().toBuffer(), "image/png"));

  test("a full-size 12 MP phone photo", async () => {
    accepted(await canvas(4000, 3000).jpeg().toBuffer(), "image/jpeg");
  });
});

describe("PDFs from scanners, printers and office programs", () => {
  async function pdfLib() {
    const pdf = await PDFDocument.create();
    pdf.addPage([595, 842]);
    return pdf;
  }

  test("pdf-lib output, with and without object streams", async () => {
    const pdf = await pdfLib();
    accepted(await pdf.save({ useObjectStreams: false }), "application/pdf");
    accepted(await pdf.save({ useObjectStreams: true }), "application/pdf");
  });

  test("incremental update (signed or edited PDF): several %%EOF", async () => {
    const original = Buffer.from(await (await pdfLib()).save());
    accepted(Buffer.concat([original, Buffer.from("\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\nstartxref\n0\n%%EOF\n")]), "application/pdf");
  });

  test.each([
    ["CRLF line ends and padding after %%EOF", "\r\n" + "\0".repeat(2048)],
    ["a trailing line feed only", "\n"],
    ["a few bytes of scanner garbage after %%EOF", "ÿþ junk"],
  ])("%s", async (_name, tail) => {
    const original = Buffer.from(await (await pdfLib()).save());
    accepted(Buffer.concat([original, Buffer.from(tail, "latin1")]), "application/pdf");
  });

  test("UTF-8 byte order mark or blank lines before the header", async () => {
    const original = Buffer.from(await (await pdfLib()).save());
    accepted(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), original]), "application/pdf");
    accepted(Buffer.concat([Buffer.from("\r\n\r\n"), original]), "application/pdf");
  });

  test("PDF 1.3 header, as older scanner firmware writes it", () => {
    const body = "%PDF-1.3\n%âãÏÓ\n1 0 obj\n<</Type/Catalog>>\nendobj\ntrailer\n<</Root 1 0 R>>\n%%EOF\r\n";
    accepted(Buffer.from(body, "latin1"), "application/pdf");
  });

  // Quartz (macOS print-to-PDF) and its image-to-PDF path are real third-party writers.
  const dir = mkdtempSync(path.join(tmpdir(), "pp-real-files-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test.skipIf(process.platform !== "darwin")("macOS Quartz PDFs (sips, cupsfilter)", async () => {
    const jpg = path.join(dir, "in.jpg");
    writeFileSync(jpg, await canvas(1200, 1600).jpeg().toBuffer());
    const viaSips = path.join(dir, "sips.pdf");
    execFileSync("/usr/bin/sips", ["-s", "format", "pdf", jpg, "--out", viaSips], { stdio: "ignore" });
    accepted(readFileSync(viaSips), "application/pdf");

    const text = path.join(dir, "in.txt");
    writeFileSync(text, "Hallo Welt\n");
    const viaCups = execFileSync("/usr/sbin/cupsfilter", ["-m", "application/pdf", text], { stdio: ["ignore", "pipe", "ignore"] });
    accepted(viaCups, "application/pdf");
  });
});

describe("what is still refused", () => {
  test("a print-job header before %PDF- (not blank bytes)", async () => {
    const pdf = Buffer.from(await (await PDFDocument.create()).save());
    expect(inspectUploadContent(Buffer.concat([Buffer.from("\u001b%-12345X@PJL\r\n"), pdf]), "application/pdf")).toMatchObject({ ok: false });
  });
});
