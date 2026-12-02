// @vitest-environment node
import { describe, expect, test } from "vitest";
import { MAX_FILENAME_BYTES, safeDocumentFilename } from "@/lib/uploads/safe-filename";

const PDF = "application/pdf";

describe("safeDocumentFilename", () => {
  test.each([
    ["Rechnung.pdf", PDF],
    ["Schulbescheinigung 2026 (neu).PDF", PDF],
    ["Führungszeugnis – Müller, Jörg.pdf", PDF],
    ["IMG_4711.jpeg", "image/jpeg"],
    ["IMG_4711.JPG", "image/jpeg"],
    ["scan.2026.09.01.png", "image/png"],
    ["Документ.pdf", PDF],
  ])("keeps the ordinary name %s", (name, mimeType) => {
    expect(safeDocumentFilename(name, mimeType)).toBe(name);
  });

  test.each([
    ["../../../etc/passwd", "passwd.pdf"],
    ["..\\..\\Windows\\System32\\evil.dll", "evil.dll.pdf"],
    ["/absolute/path/file.pdf", "file.pdf"],
    ["C:\\Users\\x\\file.pdf", "file.pdf"],
    ["C:file.pdf", "C_file.pdf"],
    ["folder/", "folder.pdf"],
    ["..", "Dokument.pdf"],
    [".", "Dokument.pdf"],
    ["/", "Dokument.pdf"],
    ["", "Dokument.pdf"],
    ["   ", "Dokument.pdf"],
    [".htaccess", "htaccess.pdf"],
    [".pdf", "pdf.pdf"],
    ["Rechnung.exe", "Rechnung.exe.pdf"],
    ["Rechnung.pdf.exe", "Rechnung.pdf.exe.pdf"],
    ["Rechnung.pdf. . .", "Rechnung.pdf"],
    ["Foto.png", "Foto.png.pdf"],
    ["a\u0000b\r\nc.pdf", "abc.pdf"],
    // Right-to-left override: would display as "annexe.pdf" reversed.
    ["ann\u202Efdp.exe", "annfdp.exe.pdf"],
    ["ze\u200Bro.pdf", "zero.pdf"],
    ['a<b>c:d"e|f?g*h.pdf', "a_b_c_d_e_f_g_h.pdf"],
    ["CON.pdf", "_CON.pdf"],
    ["nul.tar.pdf", "_nul.tar.pdf"],
    ["LPT1", "_LPT1.pdf"],
  ])("turns %j into %s", (name, expected) => {
    expect(safeDocumentFilename(name, PDF)).toBe(expected);
  });

  test("normalises decomposed umlauts", () => {
    expect(safeDocumentFilename("Mu\u0308ller.pdf", PDF)).toBe("M\u00fcller.pdf");
  });

  test.each(["a".repeat(400), "ü".repeat(400), "😀".repeat(200)])("limits the byte length without cutting a character", (stem) => {
    const result = safeDocumentFilename(`${stem}.pdf`, PDF);
    expect(Buffer.byteLength(result)).toBeLessThanOrEqual(MAX_FILENAME_BYTES);
    expect(result.endsWith(".pdf")).toBe(true);
    expect(result).not.toContain("\uFFFD");
    expect(result.length).toBeLessThanOrEqual(255); // prepare_document_upload's own limit
  });

  test("an unknown type keeps only a harmless extension", () => {
    expect(safeDocumentFilename("alt.pdf", "")).toBe("alt.pdf");
    expect(safeDocumentFilename("alt.exe", "")).toBe("alt.exe.bin");
  });

  test.each(["../a.exe", "  .x. ", "CON", `${"ü".repeat(300)}.jpg`, "a\u202Eb/c?.PDF"])("is stable when applied twice to %j", (name) => {
    const once = safeDocumentFilename(name, PDF);
    expect(safeDocumentFilename(once, PDF)).toBe(once);
  });
});
