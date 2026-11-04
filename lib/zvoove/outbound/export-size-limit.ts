// The size ceiling of one document sent to zvoove, in ONE place. zvoove
// accepts documents below 10 MB (confirmed by the project owner). 10 MB is
// read as 10,000,000 bytes, the stricter of the two usual meanings, and a
// further 1% is kept free for the multipart framing around the file:
// anything above ZVOOVE_EXPORT_MAX_BYTES is never uploaded.
//
// Pure, no I/O.

export const ZVOOVE_DOCUMENT_LIMIT_BYTES = 10_000_000;
export const ZVOOVE_EXPORT_MAX_BYTES = 9_900_000;

export function exceedsExportLimit(byteLength: number): boolean {
  return byteLength > ZVOOVE_EXPORT_MAX_BYTES;
}
