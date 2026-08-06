import type { SupabaseClient } from "@supabase/supabase-js";

const DOCUMENTS_BUCKET = "applicant-documents";

// A real, valid, minimal 1x1 transparent PNG (67 bytes) — not a real
// applicant document, generated locally rather than sourced from any
// real upload. Small enough to inline as a literal rather than
// committing a binary fixture file under tests/fixtures/.
const MINIMAL_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

export function tinyPngFixture(): { bytes: Uint8Array; mimeType: string; fileSize: number; filename: string } {
  const bytes = new Uint8Array(Buffer.from(MINIMAL_PNG_BASE64, "base64"));
  return { bytes, mimeType: "image/png", fileSize: bytes.byteLength, filename: "test-fixture.png" };
}

/**
 * Uploads the tiny PNG fixture to the given storage_path using the
 * service-role client (service_role bypasses RLS for storage.objects
 * — see review-service.ts's own comment on this exact point). Mirrors
 * only the storage half of the real upload flow; the real app performs
 * this via a signed URL and a browser XHR PUT, which isn't relevant to
 * testing the RPCs' own state transitions.
 */
export async function uploadTinyFixture(
  client: SupabaseClient,
  storagePath: string,
): Promise<void> {
  const { bytes, mimeType } = tinyPngFixture();
  const { error } = await client.storage.from(DOCUMENTS_BUCKET).upload(storagePath, bytes, {
    contentType: mimeType,
    upsert: false,
  });
  if (error) {
    throw new Error(`Failed to upload test fixture to ${storagePath}: ${error.message}`);
  }
}
