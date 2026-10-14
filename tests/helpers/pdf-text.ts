import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";

/**
 * Text of every page of a PDF, as pdf.js reads it (test-only helper). With `bodyOnly`, the running
 * header and footer (outside the body area) are dropped, so body text that continues across a
 * page break reads contiguously.
 */
export async function extractPdfPages(bytes: Uint8Array, options: { bodyOnly?: boolean } = {}): Promise<string[]> {
  const task = getDocument({ data: new Uint8Array(bytes), useSystemFonts: false, verbosity: 0 });
  const doc = await task.promise;
  const pages: string[] = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const content = await page.getTextContent();
    let text = "";
    for (const item of content.items) {
      if (!("str" in item)) continue;
      const y = item.transform[5] as number;
      if (options.bodyOnly && (y < 45 || (i > 1 && y > 800))) continue;
      text += item.str + (item.hasEOL ? "\n" : " ");
    }
    pages.push(text);
  }
  await task.destroy();
  return pages;
}

export async function extractPdfText(bytes: Uint8Array, options: { bodyOnly?: boolean } = {}): Promise<string> {
  return (await extractPdfPages(bytes, options)).join("\n");
}
