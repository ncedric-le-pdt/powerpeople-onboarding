import "server-only";
import { inflateSync, deflateSync } from "zlib";
import {
  PDFDocument,
  PDFName,
  PDFDict,
  PDFArray,
  PDFRawStream,
  PDFRef,
  PDFPage,
  PDFFont,
  StandardFonts,
  rgb,
} from "pdf-lib";
import { BelehrungGenerationError } from "@/lib/belehrungen/types";

// Low-level PDF content-stream editing, isolated to this one module —
// see lib/belehrungen/generate-belehrung-pdf.ts for why. Ported from
// the proven spike (scratchpad belehrung-pdf-spike/surgical.cjs,
// evaluated and visually verified in an earlier session) with one
// generalization: the spike only ever removed-and-replaced a baked
// date; this module also supports pure text *insertion* anchored to an
// existing label block (Name:/Vorname:/Unterschrift: — no token
// removal, just an overlay draw at a verified, computed position).
//
// Fail-closed strategy, unchanged from the spike: a block is only ever
// trusted when BOTH hold — (a) its fully decoded text matches a known,
// exact expected string, and (b) its own text-origin (Tm, mapped
// through the real page CTM, replayed via an actual q/cm/Q
// graphics-state stack — never an assumed transform) falls within a
// small tolerance box of the known position. Zero or multiple
// candidates, a decode failure, or an unexpected content-stream shape
// all abort rather than guessing.

type Matrix = { a: number; b: number; c: number; d: number; e: number; f: number };
type Point = { x: number; y: number };

const IDENTITY: Matrix = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };

function composeMatrix(m1: Matrix, m2: Matrix): Matrix {
  return {
    a: m1.a * m2.a + m1.b * m2.c,
    b: m1.a * m2.b + m1.b * m2.d,
    c: m1.c * m2.a + m1.d * m2.c,
    d: m1.c * m2.b + m1.d * m2.d,
    e: m1.e * m2.a + m1.f * m2.c + m2.e,
    f: m1.e * m2.b + m1.f * m2.d + m2.f,
  };
}

function applyCtm(ctm: Matrix, x: number, y: number): Point {
  return { x: ctm.a * x + ctm.c * y + ctm.e, y: ctm.b * x + ctm.d * y + ctm.f };
}

const CTM_TOKEN_RE =
  /(?:([\d.-]+)\s+([\d.-]+)\s+([\d.-]+)\s+([\d.-]+)\s+([\d.-]+)\s+([\d.-]+)\s+cm)|(?:^|\n)(q|Q)(?=\n)/g;

/** Replays every cm/q/Q operator from the start of the stream up to (not including) targetOffset. */
function ctmAtOffset(text: string, targetOffset: number): Matrix {
  const stack: Matrix[] = [IDENTITY];
  CTM_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CTM_TOKEN_RE.exec(text))) {
    if (m.index >= targetOffset) break;
    if (m[7] === "q") {
      stack.push(stack[stack.length - 1]);
    } else if (m[7] === "Q") {
      if (stack.length <= 1) {
        throw new BelehrungGenerationError(
          "unexpected_content_stream_structure",
          "content stream has an unbalanced 'Q' operator — refusing to trust graphics-state tracking",
        );
      }
      stack.pop();
    } else if (m[1] !== undefined) {
      const opMatrix: Matrix = { a: +m[1], b: +m[2], c: +m[3], d: +m[4], e: +m[5], f: +m[6] };
      stack[stack.length - 1] = composeMatrix(opMatrix, stack[stack.length - 1]);
    }
  }
  return stack[stack.length - 1];
}

// --- ToUnicode CMap parsing (bfchar / bfrange) — CID code -> decoded string ---
type UnicodeMap = Map<number, string>;

function parseToUnicodeCMap(cmapText: string): UnicodeMap {
  const map: UnicodeMap = new Map();
  const bfcharRe = /beginbfchar([\s\S]*?)endbfchar/g;
  const bfrangeRe = /beginbfrange([\s\S]*?)endbfrange/g;
  const hexPairRe = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g;
  const hexTripleRe = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g;

  function hexToStr(hex: string): string {
    let s = "";
    for (let i = 0; i < hex.length; i += 4) s += String.fromCharCode(parseInt(hex.slice(i, i + 4), 16));
    return s;
  }

  let m: RegExpExecArray | null;
  while ((m = bfcharRe.exec(cmapText))) {
    const body = m[1];
    let p: RegExpExecArray | null;
    while ((p = hexPairRe.exec(body))) map.set(parseInt(p[1], 16), hexToStr(p[2]));
  }
  while ((m = bfrangeRe.exec(cmapText))) {
    const body = m[1];
    let t: RegExpExecArray | null;
    while ((t = hexTripleRe.exec(body))) {
      const lo = parseInt(t[1], 16);
      const hi = parseInt(t[2], 16);
      const dst = parseInt(t[3], 16);
      for (let c = lo; c <= hi; c++) map.set(c, String.fromCharCode(dst + (c - lo)));
    }
  }
  return map;
}

async function loadFontToUnicodeMaps(pdfDoc: PDFDocument, page: PDFPage): Promise<Record<string, UnicodeMap>> {
  const resources = page.node.Resources();
  const fontDict = resources?.lookup(PDFName.of("Font"));
  const maps: Record<string, UnicodeMap> = {};
  if (!(fontDict instanceof PDFDict)) return maps;
  for (const [key, ref] of fontDict.entries()) {
    const fontObj = pdfDoc.context.lookup(ref);
    if (!(fontObj instanceof PDFDict)) continue;
    const toUnicodeRef = fontObj.get(PDFName.of("ToUnicode"));
    if (!toUnicodeRef) continue;
    const toUnicodeStream = pdfDoc.context.lookup(toUnicodeRef) as PDFRawStream;
    let bytes = toUnicodeStream.getContents();
    const filter = toUnicodeStream.dict.get(PDFName.of("Filter"));
    if (filter && String(filter) === "/FlateDecode") bytes = inflateSync(Buffer.from(bytes));
    maps[key.asString().replace("/", "")] = parseToUnicodeCMap(Buffer.from(bytes).toString("latin1"));
  }
  return maps;
}

type TextBlock = {
  start: number;
  end: number;
  raw: string;
  font: string;
  tm: [number, number, number, number, number, number];
  tjBody: string;
};

function findTextBlocks(text: string): TextBlock[] {
  const blocks: TextBlock[] = [];
  const blockRe = /BT\n((?:.|\n)*?)\nET\n/g;
  let m: RegExpExecArray | null;
  while ((m = blockRe.exec(text))) {
    const body = m[1];
    const tfMatch = body.match(/\/(\S+)\s+([\d.]+)\s+Tf/);
    const tmMatch = body.match(/([\d.-]+)\s+([\d.-]+)\s+([\d.-]+)\s+([\d.-]+)\s+([\d.-]+)\s+([\d.-]+)\s+Tm/);
    const tjMatch = body.match(/\[((?:.|\n)*?)\]\s*TJ/);
    if (!tfMatch || !tmMatch || !tjMatch) continue;
    blocks.push({
      start: m.index,
      end: m.index + m[0].length,
      raw: m[0],
      font: tfMatch[1],
      tm: tmMatch.slice(1, 7).map(Number) as TextBlock["tm"],
      tjBody: tjMatch[1],
    });
  }
  return blocks;
}

type Token = { kind: "hex"; hex: string } | { kind: "kern"; value: string };

/** Preserves exact source order — needed to splice out only the tokens for one matched substring. */
function tokenizeTJ(tjBody: string): Token[] {
  const tokens: Token[] = [];
  const re = /<([0-9A-Fa-f]+)>|(-?[\d.]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(tjBody))) {
    if (m[1] !== undefined) tokens.push({ kind: "hex", hex: m[1] });
    else tokens.push({ kind: "kern", value: m[2] });
  }
  return tokens;
}

type CharMapEntry = { tokenIndex: number; codeOffset: number };

/** Decodes tokens to text and builds a char-index -> token-index map, so a substring match can be traced back to exact hex tokens. */
function decodeTokens(
  tokens: Token[],
  unicodeMap: UnicodeMap,
): { decoded: string; charMap: CharMapEntry[]; ok: boolean } {
  let decoded = "";
  const charMap: CharMapEntry[] = [];
  let ok = true;
  tokens.forEach((tok, tokenIndex) => {
    if (tok.kind !== "hex") return;
    for (let i = 0; i < tok.hex.length; i += 4) {
      const code = parseInt(tok.hex.slice(i, i + 4), 16);
      const ch = unicodeMap.get(code);
      if (ch === undefined) {
        ok = false;
        decoded += "�";
      } else {
        decoded += ch;
      }
      charMap.push({ tokenIndex, codeOffset: i });
    }
  });
  return { decoded, charMap, ok };
}

export type PageOrigin = { x: number; y: number };

type LocatedBlock = { block: TextBlock; tokens: Token[]; decoded: string; charMap: CharMapEntry[] };

/**
 * Locates the single block whose decoded text equals `expectedText`
 * EXACTLY and whose own Tm origin, mapped through the real page CTM at
 * that exact stream position, lands within a small tolerance box of
 * `expectedOrigin`. Zero or multiple matches both abort — see module
 * comment.
 */
function locateExpectedBlock(
  streamText: string,
  blocks: TextBlock[],
  unicodeMaps: Record<string, UnicodeMap>,
  expectedText: string,
  expectedOrigin: PageOrigin,
): LocatedBlock {
  const candidates: LocatedBlock[] = [];
  for (const block of blocks) {
    const map = unicodeMaps[block.font];
    if (!map) continue;
    const tokens = tokenizeTJ(block.tjBody);
    const { decoded, charMap, ok } = decodeTokens(tokens, map);
    if (!ok || decoded !== expectedText) continue;
    const ctm = ctmAtOffset(streamText, block.start);
    const { x, y } = applyCtm(ctm, block.tm[4], block.tm[5]);
    const inRegion =
      x >= expectedOrigin.x - 2 && x <= expectedOrigin.x + 2 && y >= expectedOrigin.y - 2 && y <= expectedOrigin.y + 2;
    if (inRegion) candidates.push({ block, tokens, decoded, charMap });
  }
  if (candidates.length === 0) {
    throw new BelehrungGenerationError(
      "expected_text_not_found",
      `no content-stream block found matching the expected anchor text at the expected page region — refusing to modify`,
    );
  }
  if (candidates.length > 1) {
    throw new BelehrungGenerationError(
      "expected_text_not_found",
      `${candidates.length} content-stream blocks matched the expected anchor text/region — ambiguous, refusing to modify`,
    );
  }
  return candidates[0];
}

type RemovalSpan = { startTokenIndex: number; startCodeOffset: number; endTokenIndex: number; endCodeOffset: number };

/** Finds `oldText` as an EXACT, SINGLE substring occurrence within the block's decoded text, translated to a hex-token range. */
function findRemovalSpan(charMap: CharMapEntry[], decodedText: string, oldText: string): RemovalSpan | null {
  const occurrences: number[] = [];
  let searchFrom = 0;
  while (true) {
    const idx = decodedText.indexOf(oldText, searchFrom);
    if (idx === -1) break;
    occurrences.push(idx);
    searchFrom = idx + 1;
  }
  if (occurrences.length !== 1) return null;
  const startCharIdx = occurrences[0];
  const endCharIdx = startCharIdx + oldText.length - 1;
  const startEntry = charMap[startCharIdx];
  const endEntry = charMap[endCharIdx];
  return {
    startTokenIndex: startEntry.tokenIndex,
    startCodeOffset: startEntry.codeOffset,
    endTokenIndex: endEntry.tokenIndex,
    endCodeOffset: endEntry.codeOffset,
  };
}

/** Removes exactly the hex codes for the matched span; every token outside the span is preserved unchanged. */
function removeSpanFromTokens(tokens: Token[], span: RemovalSpan): Token[] {
  const result: Token[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (i < span.startTokenIndex || i > span.endTokenIndex) {
      result.push(tok);
      continue;
    }
    if (tok.kind === "kern") continue; // a kerning value strictly inside the removed span is dropped
    let keepBefore = "";
    let keepAfter = "";
    if (i === span.startTokenIndex) keepBefore = tok.hex.slice(0, span.startCodeOffset);
    if (i === span.endTokenIndex) keepAfter = tok.hex.slice(span.endCodeOffset + 4);
    const kept =
      i === span.startTokenIndex && i === span.endTokenIndex
        ? keepBefore + keepAfter
        : i === span.startTokenIndex
          ? keepBefore
          : i === span.endTokenIndex
            ? keepAfter
            : "";
    if (kept.length > 0) result.push({ kind: "hex", hex: kept });
  }
  return result;
}

function tokensToTJArrayString(tokens: Token[]): string {
  // A space between every token is always valid PDF array syntax — needed because two numeric
  // "kern" tokens can end up directly adjacent once the hex token that used to separate them is
  // removed (e.g. "5" and "-3" would otherwise concatenate into the invalid, unparseable "5-3").
  return "[" + tokens.map((t) => (t.kind === "hex" ? `<${t.hex}>` : t.value)).join(" ") + "]";
}

export type DateRemovalFieldSpec = {
  kind: "date-removal";
  expectedBlockText: string;
  expectedOrigin: PageOrigin;
  oldDateText: string;
  newDateText: string;
  insertion: { dx: number; dy: number; size: number };
};

export type StaticInsertionFieldSpec = {
  kind: "static-insertion";
  expectedAnchorText: string;
  expectedOrigin: PageOrigin;
  /**
   * `maxWidth`, when set, is the known usable width (points) of this
   * field's blank space on the real page before it would visually
   * collide with adjacent printed content (the next field's label, a
   * neighboring date, the page margin) — pinned per-template in
   * templates.ts from direct measurement, same as every other
   * coordinate here. Overlay text that would exceed it is shrunk
   * (never truncated) down to MIN_OVERLAY_FONT_SIZE; if it still
   * doesn't fit even at that floor, generation refuses rather than
   * silently overlapping the document — see fitOverlayFontSize.
   */
  insertion: { dx: number; dy: number; size: number; maxWidth?: number };
  /** Resolved at call time from the caller's validated applicant input — never baked into the registry. */
  text: string;
};

export type FieldSpec = DateRemovalFieldSpec | StaticInsertionFieldSpec;

type Overlay = { x: number; y: number; size: number; text: string; maxWidth?: number };

const MIN_OVERLAY_FONT_SIZE = 5;

/**
 * Returns the largest font size (down to MIN_OVERLAY_FONT_SIZE, in
 * 0.1pt steps) at which `text` renders no wider than `maxWidth` using
 * `font`'s real metrics — never a guessed average character width.
 * Throws fail-closed if even the floor size doesn't fit, rather than
 * truncating or overlapping adjacent printed content.
 */
function fitOverlayFontSize(font: PDFFont, text: string, requestedSize: number, maxWidth: number): number {
  if (font.widthOfTextAtSize(text, requestedSize) <= maxWidth) return requestedSize;
  for (let size = requestedSize - 0.1; size >= MIN_OVERLAY_FONT_SIZE; size -= 0.1) {
    if (font.widthOfTextAtSize(text, size) <= maxWidth) return Math.round(size * 10) / 10;
  }
  throw new BelehrungGenerationError(
    "invalid_input",
    `applicant text does not fit within the field's available width even at the minimum font size (${MIN_OVERLAY_FONT_SIZE}pt)`,
  );
}

/**
 * Applies every field in `fields` to `page` (page.getPage() must be
 * the already-integrity-checked page whose /Contents is a single
 * FlateDecode stream). Every field is located against, and every
 * field's absolute page coordinate is computed from, one immutable
 * pristine-stream snapshot — never the in-progress mutated copy —
 * so results are independent of both declaration order and internal
 * processing order (see the pristineText comment below). All removals
 * are then spliced into a separate mutated copy (highest offset first,
 * so earlier offsets stay valid), recompressed and reassigned, and
 * finally every overlay (new dates and inserted names alike) is drawn
 * via pdf-lib at its precomputed absolute page coordinate.
 *
 * Returns one record per date-removal field, each carrying that
 * field's own oldDateText alongside its own edited block's post-edit
 * decoded text — never a bare positional array the caller would have
 * to re-pair by index — so the caller can run its own independent
 * "this field's old date is truly gone" check per field. See
 * generate-belehrung-pdf.ts's assertOldDateFullyRemoved.
 */
export async function applyFieldsToPage(
  pdfDoc: PDFDocument,
  page: PDFPage,
  fields: FieldSpec[],
): Promise<{ dateRemovalResults: { oldDateText: string; decoded: string }[] }> {
  const contentsArr = page.node.Contents();
  if (!(contentsArr instanceof PDFArray) || contentsArr.size() !== 1) {
    throw new BelehrungGenerationError(
      "unexpected_content_stream_structure",
      "page /Contents is not a single-stream array as expected — refusing to edit",
    );
  }
  const streamRef = contentsArr.get(0) as PDFRef;
  const rawStream = pdfDoc.context.lookup(streamRef) as PDFRawStream;
  const filter = rawStream.dict.get(PDFName.of("Filter"));
  if (!filter || String(filter) !== "/FlateDecode") {
    throw new BelehrungGenerationError(
      "unexpected_content_stream_structure",
      "page content stream is not FlateDecode as expected — refusing to edit",
    );
  }

  const unicodeMaps = await loadFontToUnicodeMaps(pdfDoc, page);
  // `pristineText` is never mutated and is the ONLY text CTM computation
  // ever reads from below — every field's absolute page coordinate is
  // therefore independent of every other field's edit and of processing
  // order. `text` is the separate, mutated copy that accumulates the
  // actual splices and is what finally gets recompressed. See the
  // module-level comment for why reading a snapshot instead of the
  // in-progress mutated text is safe: removals only ever strip TJ
  // tokens inside their own block, never a q/cm/Q operator, so replaying
  // the graphics-state stack from a snapshot gives the exact same
  // result a fully-mutated read would — this makes that equivalence
  // structural instead of relying on every field happening to appear
  // before every removal in stream order.
  const pristineText = inflateSync(Buffer.from(rawStream.getContents())).toString("latin1");
  let text = pristineText;
  const blocks = findTextBlocks(pristineText);

  type LocatedDateRemoval = { spec: DateRemovalFieldSpec; located: LocatedBlock; span: RemovalSpan };
  type LocatedStaticInsertion = { spec: StaticInsertionFieldSpec; located: LocatedBlock };
  type Located = LocatedDateRemoval | LocatedStaticInsertion;

  const located: Located[] = fields.map((spec) => {
    if (spec.kind === "date-removal") {
      const found = locateExpectedBlock(pristineText, blocks, unicodeMaps, spec.expectedBlockText, spec.expectedOrigin);
      const span = findRemovalSpan(found.charMap, found.decoded, spec.oldDateText);
      if (!span) {
        throw new BelehrungGenerationError(
          "expected_text_not_found",
          "expected old date text was not found exactly once inside the matched block — refusing to modify",
        );
      }
      return { spec, located: found, span };
    }
    const found = locateExpectedBlock(pristineText, blocks, unicodeMaps, spec.expectedAnchorText, spec.expectedOrigin);
    return { spec, located: found };
  });

  // Removals highest-offset-first, so earlier byte offsets stay valid while splicing `text`
  // (this ordering is purely about safe string splicing — it no longer has any bearing on
  // coordinate correctness, since every coordinate below is read from `pristineText`).
  const isDateRemoval = (l: Located): l is LocatedDateRemoval => l.spec.kind === "date-removal";
  const removals = located.filter(isDateRemoval);
  removals.sort((a, b) => b.located.block.start - a.located.block.start);

  const overlays: Overlay[] = [];
  // Each result carries its own field's oldDateText alongside its own edited block's
  // decoded text — never a bare positional array the caller must re-pair by index
  // against a separately-ordered list (see generate-belehrung-pdf.ts's own comment).
  const dateRemovalResults: { oldDateText: string; decoded: string }[] = [];

  for (const { spec, located: found, span } of removals) {
    const newTokens = removeSpanFromTokens(found.tokens, span);
    const newTjArrayStr = tokensToTJArrayString(newTokens);
    const oldTjArrayStr = "[" + found.block.tjBody + "]";
    const newRaw = found.block.raw.replace(oldTjArrayStr, newTjArrayStr);
    text = text.slice(0, found.block.start) + newRaw + text.slice(found.block.end);

    const ctm = ctmAtOffset(pristineText, found.block.start);
    const { x, y } = applyCtm(ctm, found.block.tm[4], found.block.tm[5]);
    overlays.push({ x: x + spec.insertion.dx, y: y + spec.insertion.dy, size: spec.insertion.size, text: spec.newDateText });

    const { decoded } = decodeTokens(newTokens, unicodeMaps[found.block.font]);
    dateRemovalResults.push({ oldDateText: spec.oldDateText, decoded });
  }

  for (const entry of located) {
    if (entry.spec.kind !== "static-insertion") continue;
    const ctm = ctmAtOffset(pristineText, entry.located.block.start);
    const { x, y } = applyCtm(ctm, entry.located.block.tm[4], entry.located.block.tm[5]);
    overlays.push({
      x: x + entry.spec.insertion.dx,
      y: y + entry.spec.insertion.dy,
      size: entry.spec.insertion.size,
      text: entry.spec.text,
      maxWidth: entry.spec.insertion.maxWidth,
    });
  }

  const newCompressed = deflateSync(Buffer.from(text, "latin1"));
  const newRawStream = PDFRawStream.of(rawStream.dict.clone(pdfDoc.context), newCompressed);
  newRawStream.dict.set(PDFName.of("Length"), pdfDoc.context.obj(newCompressed.length));
  pdfDoc.context.assign(streamRef, newRawStream);

  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  for (const ins of overlays) {
    const size = ins.maxWidth !== undefined ? fitOverlayFontSize(font, ins.text, ins.size, ins.maxWidth) : ins.size;
    page.drawText(ins.text, { x: ins.x, y: ins.y, size, font, color: rgb(0, 0, 0) });
  }

  return { dateRemovalResults };
}

// --- Test/verification support -----------------------------------
//
// Everything below is used by the automated test suite (and would be
// equally valid for any future independent output-verification tool)
// to inspect a *generated* PDF's actual text content from scratch —
// deliberately decoupled from the bookkeeping applyFieldsToPage does
// during generation, so a bug there wouldn't also hide itself here.
// Not used by generate-belehrung-pdf.ts itself.

/** Decodes every CID-encoded ([...] TJ) block's text across every content stream on `page`. */
async function decodeAllCidBlocks(pdfDoc: PDFDocument, page: PDFPage): Promise<string[]> {
  const unicodeMaps = await loadFontToUnicodeMaps(pdfDoc, page);
  const contents = page.node.Contents();
  const streamRefs = contents instanceof PDFArray ? contents.asArray() : [contents];
  const decoded: string[] = [];
  for (const ref of streamRefs) {
    const stream = pdfDoc.context.lookup(ref) as PDFRawStream;
    const filter = stream.dict.get(PDFName.of("Filter"));
    const raw = Buffer.from(stream.getContents());
    const bytes = filter && String(filter) === "/FlateDecode" ? inflateSync(raw) : raw;
    const text = bytes.toString("latin1");
    for (const block of findTextBlocks(text)) {
      const map = unicodeMaps[block.font];
      if (!map) continue;
      const { decoded: blockText, ok } = decodeTokens(tokenizeTJ(block.tjBody), map);
      if (ok) decoded.push(blockText);
    }
  }
  return decoded;
}

/** Decodes every literal `<hexbytes> Tj` operator (pdf-lib's own overlay-text encoding — one byte per hex pair, no CMap) across every content stream on `page`. */
function decodeAllLiteralHexBlocks(pdfDoc: PDFDocument, page: PDFPage): string[] {
  const contents = page.node.Contents();
  const streamRefs = contents instanceof PDFArray ? contents.asArray() : [contents];
  const decoded: string[] = [];
  const tjHexRe = /<([0-9A-Fa-f]+)>\s*Tj/g;
  for (const ref of streamRefs) {
    const stream = pdfDoc.context.lookup(ref) as PDFRawStream;
    const filter = stream.dict.get(PDFName.of("Filter"));
    const raw = Buffer.from(stream.getContents());
    const bytes = filter && String(filter) === "/FlateDecode" ? inflateSync(raw) : raw;
    const text = bytes.toString("latin1");
    let m: RegExpExecArray | null;
    tjHexRe.lastIndex = 0;
    while ((m = tjHexRe.exec(text))) {
      const hex = m[1];
      let s = "";
      for (let i = 0; i < hex.length; i += 2) s += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
      decoded.push(s);
    }
  }
  return decoded;
}

/**
 * Full independent text extraction for test verification: every
 * CID-decoded template block plus every literal-hex overlay block on
 * the given page, each as a separate string (never concatenated,
 * since callers generally want to search/count within one field's own
 * text, not accidentally match across a field boundary).
 */
export async function extractPageTextBlocksForVerification(
  pdfBytes: Buffer,
  pageIndex: number,
): Promise<{ cidBlocks: string[]; overlayBlocks: string[] }> {
  const pdfDoc = await PDFDocument.load(pdfBytes);
  const page = pdfDoc.getPages()[pageIndex];
  const cidBlocks = await decodeAllCidBlocks(pdfDoc, page);
  const overlayBlocks = decodeAllLiteralHexBlocks(pdfDoc, page);
  return { cidBlocks, overlayBlocks };
}

export type OverlayDrawInstruction = { text: string; size: number; x: number; y: number };

/**
 * Like extractPageTextBlocksForVerification's overlayBlocks, but also
 * captures the font size and absolute page position pdf-lib actually
 * drew each overlay at (from that same `/Helvetica-N SIZE Tf ... 1 0 0
 * 1 X Y Tm ... <hex> Tj` sequence — identity rotation/scale, only
 * translation, matches pdf-lib's own drawText output exactly). Lets
 * tests verify shrink-to-fit's chosen size, and that one overlay's
 * position is unaffected by unrelated edits elsewhere on the page,
 * without exposing any new production entry point.
 */
export async function extractOverlayDrawInstructions(
  pdfBytes: Buffer,
  pageIndex: number,
): Promise<OverlayDrawInstruction[]> {
  const pdfDoc = await PDFDocument.load(pdfBytes);
  const page = pdfDoc.getPages()[pageIndex];
  const contents = page.node.Contents();
  const streamRefs = contents instanceof PDFArray ? contents.asArray() : [contents];
  const drawRe = /\/Helvetica-\d+\s+([\d.]+)\s+Tf[\s\S]*?1 0 0 1 ([\d.-]+) ([\d.-]+) Tm\s*\n<([0-9A-Fa-f]+)>\s*Tj/g;
  const instructions: OverlayDrawInstruction[] = [];
  for (const ref of streamRefs) {
    const stream = pdfDoc.context.lookup(ref) as PDFRawStream;
    const filter = stream.dict.get(PDFName.of("Filter"));
    const raw = Buffer.from(stream.getContents());
    const bytes = filter && String(filter) === "/FlateDecode" ? inflateSync(raw) : raw;
    const text = bytes.toString("latin1");
    let m: RegExpExecArray | null;
    drawRe.lastIndex = 0;
    while ((m = drawRe.exec(text))) {
      const hex = m[4];
      let decoded = "";
      for (let i = 0; i < hex.length; i += 2) decoded += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
      instructions.push({ text: decoded, size: Number(m[1]), x: Number(m[2]), y: Number(m[3]) });
    }
  }
  return instructions;
}
