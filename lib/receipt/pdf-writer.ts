import { PDFDocument, rgb, type PDFFont, type PDFPage, type RGB } from "pdf-lib";

// Small flowing-layout toolkit for the receipt: wrapped text, label/value rows, simple tables,
// automatic page breaks. Pure geometry over pdf-lib; no data knowledge. Every measurement uses the
// embedded font's real glyph widths, so text can neither clip nor overlap. Values with no break
// opportunity (IBAN, hashes, very long tokens) are broken at character level.

export const PAGE_WIDTH = 595.28;
export const PAGE_HEIGHT = 841.89;
export const MARGIN_X = 48;
export const MARGIN_TOP = 56;
export const MARGIN_BOTTOM = 52;
export const CONTENT_WIDTH = PAGE_WIDTH - 2 * MARGIN_X;

export const COLORS = {
  text: rgb(0.1, 0.1, 0.12),
  muted: rgb(0.4, 0.4, 0.45),
  rule: rgb(0.8, 0.8, 0.84),
  accent: rgb(0.1, 0.25, 0.45),
  band: rgb(0.945, 0.95, 0.96),
  warnBg: rgb(1, 0.95, 0.85),
  warnText: rgb(0.45, 0.28, 0),
} as const;

export type Fonts = { regular: PDFFont; bold: PDFFont };

/** Replaces characters the font cannot draw; reports whether any were replaced. */
export function sanitizeForFont(font: PDFFont, text: string): { text: string; replaced: boolean } {
  const supported = font.getCharacterSet();
  let replaced = false;
  let out = "";
  for (const char of text.normalize("NFC")) {
    const cp = char.codePointAt(0)!;
    if (cp === 0x0a) {
      out += "\n";
    } else if (cp === 0x09 || cp === 0x0d || cp === 0xa0 || cp === 0x202f) {
      out += " ";
    } else if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0) || cp === 0x200b || cp === 0x2028 || cp === 0x2029) {
      // control / invisible: dropped without a marker, they carry no visible content
    } else if (supported.includes(cp)) {
      out += char;
    } else {
      out += "?";
      replaced = true;
    }
  }
  return { text: out, replaced };
}

export function wrapText(text: string, font: PDFFont, size: number, maxWidth: number): string[] {
  const lines: string[] = [];
  for (const paragraph of text.split("\n")) {
    if (paragraph.trim() === "") {
      lines.push("");
      continue;
    }
    let current = "";
    for (const word of paragraph.split(/ +/)) {
      if (word === "") continue;
      const candidate = current === "" ? word : `${current} ${word}`;
      if (font.widthOfTextAtSize(candidate, size) <= maxWidth) {
        current = candidate;
        continue;
      }
      if (current !== "") {
        lines.push(current);
        current = "";
      }
      if (font.widthOfTextAtSize(word, size) <= maxWidth) {
        current = word;
        continue;
      }
      // A single token wider than the column: break by character.
      let chunk = "";
      for (const char of word) {
        if (font.widthOfTextAtSize(chunk + char, size) > maxWidth && chunk !== "") {
          lines.push(chunk);
          chunk = char;
        } else {
          chunk += char;
        }
      }
      current = chunk;
    }
    lines.push(current);
  }
  return lines;
}

export class PdfWriter {
  readonly doc: PDFDocument;
  readonly fonts: Fonts;
  private page: PDFPage;
  private y: number;
  private unrenderable = false;
  readonly pages: PDFPage[] = [];

  constructor(doc: PDFDocument, fonts: Fonts) {
    this.doc = doc;
    this.fonts = fonts;
    this.page = this.addPage();
    this.y = PAGE_HEIGHT - MARGIN_TOP;
  }

  get hadUnrenderableCharacters(): boolean {
    return this.unrenderable;
  }

  private addPage(): PDFPage {
    const page = this.doc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
    this.pages.push(page);
    return page;
  }

  private newPage(): void {
    this.page = this.addPage();
    this.y = PAGE_HEIGHT - MARGIN_TOP;
  }

  /** Starts a new page unless at least `height` points remain. */
  ensureSpace(height: number): void {
    if (this.y - height < MARGIN_BOTTOM) {
      this.newPage();
    }
  }

  gap(points: number): void {
    this.y -= points;
  }

  private clean(text: string, font: PDFFont): string {
    const result = sanitizeForFont(font, text);
    if (result.replaced) this.unrenderable = true;
    return result.text;
  }

  private drawLines(
    lines: string[],
    x: number,
    font: PDFFont,
    size: number,
    leading: number,
    color: RGB,
  ): void {
    for (const line of lines) {
      this.ensureSpace(leading);
      this.y -= leading;
      if (line !== "") {
        this.page.drawText(line, { x, y: this.y + (leading - size) * 0.35, font, size, color });
      }
    }
  }

  title(text: string, subtitle?: string): void {
    const size = 22;
    this.ensureSpace(size + 30);
    this.drawLines(
      wrapText(this.clean(text, this.fonts.bold), this.fonts.bold, size, CONTENT_WIDTH),
      MARGIN_X,
      this.fonts.bold,
      size,
      size * 1.25,
      COLORS.accent,
    );
    if (subtitle) {
      this.drawLines(
        wrapText(this.clean(subtitle, this.fonts.regular), this.fonts.regular, 10, CONTENT_WIDTH),
        MARGIN_X,
        this.fonts.regular,
        10,
        14,
        COLORS.muted,
      );
    }
    this.gap(8);
  }

  heading(text: string): void {
    const size = 13;
    this.gap(10);
    // Keep the heading together with at least the first rows that follow.
    this.ensureSpace(size * 1.4 + 70);
    this.drawLines(
      wrapText(this.clean(text, this.fonts.bold), this.fonts.bold, size, CONTENT_WIDTH),
      MARGIN_X,
      this.fonts.bold,
      size,
      size * 1.4,
      COLORS.accent,
    );
    this.page.drawLine({
      start: { x: MARGIN_X, y: this.y - 2 },
      end: { x: MARGIN_X + CONTENT_WIDTH, y: this.y - 2 },
      thickness: 0.8,
      color: COLORS.accent,
    });
    this.gap(8);
  }

  subheading(text: string): void {
    const size = 10.5;
    this.gap(5);
    this.ensureSpace(size * 1.5 + 40);
    this.drawLines(
      wrapText(this.clean(text, this.fonts.bold), this.fonts.bold, size, CONTENT_WIDTH),
      MARGIN_X,
      this.fonts.bold,
      size,
      size * 1.5,
      COLORS.text,
    );
    this.gap(2);
  }

  paragraph(text: string, options: { muted?: boolean; size?: number; bold?: boolean } = {}): void {
    const size = options.size ?? 9.5;
    const font = options.bold ? this.fonts.bold : this.fonts.regular;
    this.drawLines(
      wrapText(this.clean(text, font), font, size, CONTENT_WIDTH),
      MARGIN_X,
      font,
      size,
      size * 1.4,
      options.muted ? COLORS.muted : COLORS.text,
    );
    this.gap(3);
  }

  /** A shaded call-out box (used for the legacy-evidence notice). */
  notice(text: string): void {
    const size = 9.5;
    const leading = size * 1.4;
    const padding = 7;
    const lines = wrapText(this.clean(text, this.fonts.regular), this.fonts.regular, size, CONTENT_WIDTH - 2 * padding);
    const height = lines.length * leading + 2 * padding;
    this.ensureSpace(Math.min(height, PAGE_HEIGHT - MARGIN_TOP - MARGIN_BOTTOM));
    this.page.drawRectangle({
      x: MARGIN_X,
      y: this.y - height,
      width: CONTENT_WIDTH,
      height,
      color: COLORS.warnBg,
    });
    this.y -= padding;
    this.drawLines(lines, MARGIN_X + padding, this.fonts.regular, size, leading, COLORS.warnText);
    this.y -= padding + 4;
  }

  /** Two-column label / value row. Wraps both columns; a long value flows across pages. */
  row(label: string, value: string, options: { labelWidth?: number; note?: string } = {}): void {
    const labelWidth = options.labelWidth ?? 170;
    const gapWidth = 12;
    const valueWidth = CONTENT_WIDTH - labelWidth - gapWidth;
    const size = 9.5;
    const leading = size * 1.4;
    const labelLines = wrapText(this.clean(label, this.fonts.regular), this.fonts.regular, size, labelWidth);
    const valueText = options.note ? `${value}\n${options.note}` : value;
    const valueLines = wrapText(this.clean(valueText, this.fonts.regular), this.fonts.regular, size, valueWidth);
    const lineCount = Math.max(labelLines.length, valueLines.length);

    // Keep short rows whole; a row taller than a page is split line by line.
    const rowHeight = lineCount * leading;
    if (rowHeight < PAGE_HEIGHT - MARGIN_TOP - MARGIN_BOTTOM) {
      this.ensureSpace(rowHeight + 4);
    }

    for (let i = 0; i < lineCount; i++) {
      this.ensureSpace(leading);
      this.y -= leading;
      const baseline = this.y + (leading - size) * 0.35;
      const labelLine = labelLines[i];
      if (labelLine) {
        this.page.drawText(labelLine, {
          x: MARGIN_X,
          y: baseline,
          font: this.fonts.regular,
          size,
          color: COLORS.muted,
        });
      }
      const valueLine = valueLines[i];
      if (valueLine) {
        this.page.drawText(valueLine, {
          x: MARGIN_X + labelWidth + gapWidth,
          y: baseline,
          font: this.fonts.regular,
          size,
          color: COLORS.text,
        });
      }
    }
    this.page.drawLine({
      start: { x: MARGIN_X, y: this.y - 2 },
      end: { x: MARGIN_X + CONTENT_WIDTH, y: this.y - 2 },
      thickness: 0.3,
      color: COLORS.rule,
    });
    this.y -= 4;
  }

  /** Table with proportional column widths; header repeats on each new page. */
  table(columns: { header: string; weight: number }[], rows: string[][]): void {
    const size = 8.5;
    const leading = size * 1.4;
    const totalWeight = columns.reduce((sum, column) => sum + column.weight, 0);
    const padding = 4;
    const widths = columns.map((column) => (column.weight / totalWeight) * CONTENT_WIDTH);

    const drawHeader = () => {
      this.ensureSpace(leading + 12);
      this.y -= leading + 2;
      this.page.drawRectangle({
        x: MARGIN_X,
        y: this.y - 3,
        width: CONTENT_WIDTH,
        height: leading + 4,
        color: COLORS.band,
      });
      let x = MARGIN_X;
      columns.forEach((column, index) => {
        this.page.drawText(this.clean(column.header, this.fonts.bold), {
          x: x + padding,
          y: this.y + 1,
          font: this.fonts.bold,
          size,
          color: COLORS.text,
        });
        x += widths[index];
      });
      this.y -= 4;
    };

    drawHeader();
    for (const row of rows) {
      const cells = row.map((cell, index) =>
        wrapText(this.clean(cell, this.fonts.regular), this.fonts.regular, size, widths[index] - 2 * padding),
      );
      const lineCount = Math.max(...cells.map((cell) => cell.length));
      if (this.y - lineCount * leading - 6 < MARGIN_BOTTOM) {
        // Not enough room for this row. A row taller than a full page cannot be kept whole.
        if (lineCount * leading < PAGE_HEIGHT - MARGIN_TOP - MARGIN_BOTTOM - 40) {
          this.newPage();
          drawHeader();
        }
      }
      for (let i = 0; i < lineCount; i++) {
        if (this.y - leading < MARGIN_BOTTOM) {
          this.newPage();
          drawHeader();
        }
        this.y -= leading;
        let x = MARGIN_X;
        cells.forEach((cell, index) => {
          const line = cell[i];
          if (line) {
            this.page.drawText(line, {
              x: x + padding,
              y: this.y + (leading - size) * 0.35,
              font: this.fonts.regular,
              size,
              color: COLORS.text,
            });
          }
          x += widths[index];
        });
      }
      this.page.drawLine({
        start: { x: MARGIN_X, y: this.y - 2 },
        end: { x: MARGIN_X + CONTENT_WIDTH, y: this.y - 2 },
        thickness: 0.3,
        color: COLORS.rule,
      });
      this.y -= 4;
    }
    this.gap(2);
  }

  /** Header/footer on every page once the page count is known. */
  stampPages(footerLeft: string, headerRight: string): void {
    const total = this.pages.length;
    const size = 8;
    const left = this.clean(footerLeft, this.fonts.regular);
    const headerText = this.clean(headerRight, this.fonts.regular);
    this.pages.forEach((page, index) => {
      page.drawLine({
        start: { x: MARGIN_X, y: MARGIN_BOTTOM - 14 },
        end: { x: MARGIN_X + CONTENT_WIDTH, y: MARGIN_BOTTOM - 14 },
        thickness: 0.4,
        color: COLORS.rule,
      });
      page.drawText(left, { x: MARGIN_X, y: MARGIN_BOTTOM - 27, font: this.fonts.regular, size, color: COLORS.muted });
      const pageLabel = `Seite ${index + 1} von ${total}`;
      page.drawText(pageLabel, {
        x: MARGIN_X + CONTENT_WIDTH - this.fonts.regular.widthOfTextAtSize(pageLabel, size),
        y: MARGIN_BOTTOM - 27,
        font: this.fonts.regular,
        size,
        color: COLORS.muted,
      });
      if (index > 0) {
        page.drawText(headerText, {
          x: MARGIN_X,
          y: PAGE_HEIGHT - MARGIN_TOP + 22,
          font: this.fonts.regular,
          size,
          color: COLORS.muted,
        });
      }
    });
  }
}
