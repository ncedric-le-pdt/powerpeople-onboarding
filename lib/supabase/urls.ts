import "server-only";

/**
 * The Supabase gateway address reachable from this server process
 * itself. Self-hosted production sets SUPABASE_INTERNAL_URL to the
 * gateway's internal loopback address — nginx only proxies /storage/v1/
 * publicly (see deploy/nginx/supabase-storage-proxy.conf), so a
 * server-side call through the public NEXT_PUBLIC_SUPABASE_URL would
 * 404 for every other path (auth/v1, rest/v1, ...). Local dev, CI, and
 * a hosted Supabase.com project have no such split — both are the same
 * origin there — so this falls back to NEXT_PUBLIC_SUPABASE_URL when
 * SUPABASE_INTERNAL_URL isn't set.
 */
export function getSupabaseInternalUrl(): string {
  const url = process.env.SUPABASE_INTERNAL_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
  if (!url) {
    throw new Error(
      "Missing required environment variable: SUPABASE_INTERNAL_URL (or NEXT_PUBLIC_SUPABASE_URL as a fallback)",
    );
  }
  return url;
}

/**
 * Rewrites a Storage signed URL — built by the SDK against
 * getSupabaseInternalUrl() — onto the public origin a real browser can
 * reach. Only the origin changes; path and query (including the signed
 * token) pass through untouched, because the token is bound to the
 * object path and an expiry, never to a hostname, and nginx proxies
 * /storage/v1/ through to the same path with no rewriting. Every signed
 * URL handed to a browser must go through this.
 */
export function toPublicStorageUrl(internalSignedUrl: string): string {
  const publicOrigin = process.env.NEXT_PUBLIC_SUPABASE_URL;
  if (!publicOrigin) {
    throw new Error("Missing required environment variable: NEXT_PUBLIC_SUPABASE_URL");
  }
  const { pathname, search } = new URL(internalSignedUrl);
  return `${publicOrigin}${pathname}${search}`;
}
