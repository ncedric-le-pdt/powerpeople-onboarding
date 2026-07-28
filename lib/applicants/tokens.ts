import { createHash, randomBytes, randomUUID } from "crypto";

/** Cryptographically secure, URL-safe secret resume token. Never store this raw value. */
export function generateResumeToken(): string {
  return randomBytes(32).toString("base64url");
}

/** SHA-256 hash of the raw secret resume token, hex-encoded. Safe to store. */
export function hashResumeToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** Random public lookup id. Not a secret — safe to expose in URLs. */
export function generateResumeTokenId(): string {
  return randomUUID();
}
