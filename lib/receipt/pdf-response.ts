/**
 * HTTP response for a verified receipt PDF. Served from this app's own origin through an
 * authenticated route (never a storage URL), so the headers are strict: no caching, no sniffing,
 * and a sandboxing CSP so nothing inside the document can act as a page of this origin.
 */
export function receiptPdfResponse(bytes: Buffer, filename: string, asDownload: boolean): Response {
  const disposition = asDownload ? "attachment" : "inline";
  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `${disposition}; filename="${filename}"`,
      "Content-Length": String(bytes.byteLength),
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "sandbox; default-src 'none'",
      "Referrer-Policy": "no-referrer",
    },
  });
}

export function receiptErrorResponse(status: 400 | 401 | 404 | 409 | 502): Response {
  const messages = {
    400: "Ungültige Anfrage.",
    401: "Diese Aktion ist nicht verfügbar. Bitte melden Sie sich erneut an.",
    404: "Der Einreichungsnachweis wurde nicht gefunden.",
    409: "Der Einreichungsnachweis ist noch nicht verfügbar.",
    502: "Der Einreichungsnachweis ist derzeit nicht abrufbar.",
  } as const;
  return Response.json({ error: messages[status] }, { status, headers: { "Cache-Control": "no-store" } });
}
