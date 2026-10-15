import { PDFDocument, rgb, type PDFFont, type PDFImage, type PDFPage, type RGB } from "pdf-lib";

// Small flowing-layout toolkit for the receipt: wrapped text, label/value rows, simple tables,
// automatic page breaks. Pure geometry over pdf-lib; no data knowledge. Every measurement uses the
// embedded font's real glyph widths, so text can neither clip nor overlap. Values with no break
// opportunity (IBAN, hashes, very long tokens) are broken at character level.

export const PAGE_WIDTH = 595.28;
export const PAGE_HEIGHT = 841.89;
export const MARGIN_X = 48;
// Room for the running header (logo + rule) on every page; the body starts below it.
export const MARGIN_TOP = 86;
export const MARGIN_BOTTOM = 52;
export const CONTENT_WIDTH = PAGE_WIDTH - 2 * MARGIN_X;

// PowerPeople brand (app/globals.css): pink #e40046, charcoal #44444f, muted #6b6b74,
// light background #f7f7f8, border #e5e5e7. Text is charcoal and headings are charcoal bold, so
// the document stays fully legible in black-and-white print; pink is only an accent (bars, rules).
const hex = (value: string) =>
  rgb(
    parseInt(value.slice(1, 3), 16) / 255,
    parseInt(value.slice(3, 5), 16) / 255,
    parseInt(value.slice(5, 7), 16) / 255,
  );

export const COLORS = {
  text: hex("#2b2b33"),
  heading: hex("#44444f"),
  muted: hex("#6b6b74"),
  rule: hex("#e5e5e7"),
  accent: hex("#e40046"),
  band: hex("#f7f7f8"),
  warnBg: rgb(1, 0.95, 0.85),
  warnText: rgb(0.45, 0.28, 0),
} as const;

/** The embedded logo and the size it is drawn at (points). */
export type Logo = { image: PDFImage; width: number; height: number };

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
  private readonly logo: Logo | null;

  constructor(doc: PDFDocument, fonts: Fonts, logo: Logo | null = null) {
    this.doc = doc;
    this.fonts = fonts;
    this.logo = logo;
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
    const size = 21;
    this.ensureSpace(size + 40);
    this.drawLines(
      wrapText(this.clean(text, this.fonts.bold), this.fonts.bold, size, CONTENT_WIDTH),
      MARGIN_X,
      this.fonts.bold,
      size,
      size * 1.25,
      COLORS.heading,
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
    this.gap(6);
    this.page.drawRectangle({ x: MARGIN_X, y: this.y, width: 44, height: 2.5, color: COLORS.accent });
    this.gap(10);
  }

  heading(text: string): void {
    const size = 12.5;
    const indent = 10;
    this.gap(12);
    // Keep the heading together with at least the first rows that follow.
    this.ensureSpace(size * 1.4 + 70);
    const lines = wrapText(this.clean(text, this.fonts.bold), this.fonts.bold, size, CONTENT_WIDTH - indent);
    // Pink accent bar beside the heading; the heading text itself is charcoal bold.
    this.page.drawRectangle({
      x: MARGIN_X,
      y: this.y - lines.length * size * 1.4 + 2,
      width: 3,
      height: lines.length * size * 1.4 - 2,
      color: COLORS.accent,
    });
    this.drawLines(lines, MARGIN_X + indent, this.fonts.bold, size, size * 1.4, COLORS.heading);
    this.page.drawLine({
      start: { x: MARGIN_X, y: this.y - 3 },
      end: { x: MARGIN_X + CONTENT_WIDTH, y: this.y - 3 },
      thickness: 0.8,
      color: COLORS.rule,
    });
    this.gap(9);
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
      COLORS.heading,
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
    const lines = wrapText(this.clean(text, this.fonts.regular), this.fonts.regular, size, CONTENT_WIDTH - 2 * padding - 3);
    const height = lines.length * leading + 2 * padding;
    this.ensureSpace(Math.min(height, PAGE_HEIGHT - MARGIN_TOP - MARGIN_BOTTOM));
    this.page.drawRectangle({
      x: MARGIN_X,
      y: this.y - height,
      width: CONTENT_WIDTH,
      height,
      color: COLORS.warnBg,
    });
    this.page.drawRectangle({ x: MARGIN_X, y: this.y - height, width: 3, height, color: COLORS.accent });
    this.y -= padding;
    this.drawLines(lines, MARGIN_X + padding + 3, this.fonts.regular, size, leading, COLORS.warnText);
    this.y -= padding + 4;
  }

  /** Two-column label / value row. Wraps both columns; a long value flows across pages. */
  row(label: string, value: string, options: { labelWidth?: number; note?: string; shaded?: boolean } = {}): void {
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

    const shade = (bottom: number, height: number) => {
      if (options.shaded) {
        this.page.drawRectangle({ x: MARGIN_X, y: bottom, width: CONTENT_WIDTH, height, color: COLORS.band });
      }
    };

    for (let i = 0; i < lineCount; i++) {
      this.ensureSpace(leading);
      this.y -= leading;
      shade(this.y, leading);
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
    shade(this.y - 4, 4);
    this.page.drawLine({
      start: { x: MARGIN_X, y: this.y - 2 },
      end: { x: MARGIN_X + CONTENT_WIDTH, y: this.y - 2 },
      thickness: 0.6,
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
      this.page.drawLine({
        start: { x: MARGIN_X, y: this.y - 3 },
        end: { x: MARGIN_X + CONTENT_WIDTH, y: this.y - 3 },
        thickness: 1,
        color: COLORS.accent,
      });
      let x = MARGIN_X;
      columns.forEach((column, index) => {
        this.page.drawText(this.clean(column.header, this.fonts.bold), {
          x: x + padding,
          y: this.y + 1,
          font: this.fonts.bold,
          size,
          color: COLORS.heading,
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
        thickness: 0.6,
        color: COLORS.rule,
      });
      this.y -= 4;
    }
    this.gap(2);
  }

  /**
   * Running header (logo, pink rule, name on continuation pages) and footer (confidentiality line,
   * page number) on every page once the page count is known.
   */
  stampPages(footerLeft: string, headerRight: string): void {
    const total = this.pages.length;
    const size = 8;
    const left = this.clean(footerLeft, this.fonts.regular);
    const headerText = this.clean(headerRight, this.fonts.regular);
    const ruleY = PAGE_HEIGHT - 68;
    this.pages.forEach((page, index) => {
      if (this.logo) {
        page.drawImage(this.logo.image, {
          x: MARGIN_X,
          y: PAGE_HEIGHT - 24 - this.logo.height,
          width: this.logo.width,
          height: this.logo.height,
        });
      }
      // Header: thin charcoal-grey rule with a short pink accent segment at its start.
      page.drawLine({
        start: { x: MARGIN_X, y: ruleY },
        end: { x: MARGIN_X + CONTENT_WIDTH, y: ruleY },
        thickness: 0.8,
        color: COLORS.rule,
      });
      page.drawRectangle({ x: MARGIN_X, y: ruleY - 0.9, width: 44, height: 2.2, color: COLORS.accent });
      if (index > 0 && headerText !== "") {
        page.drawText(headerText, {
          x: MARGIN_X + CONTENT_WIDTH - this.fonts.regular.widthOfTextAtSize(headerText, size),
          y: PAGE_HEIGHT - 40,
          font: this.fonts.regular,
          size,
          color: COLORS.muted,
        });
      }
      page.drawLine({
        start: { x: MARGIN_X, y: MARGIN_BOTTOM - 14 },
        end: { x: MARGIN_X + CONTENT_WIDTH, y: MARGIN_BOTTOM - 14 },
        thickness: 0.6,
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
    });
  }
}
