/** How long the response link of an information request stays valid. */
export const INFORMATION_REQUEST_TTL_DAYS = 14;

/** Limits shared by the database constraints, the Server Actions and the forms. */
export const INFORMATION_REQUEST_MESSAGE_MAX_LENGTH = 2000;
export const INFORMATION_REQUEST_ANSWER_MAX_LENGTH = 5000;

export function informationRequestExpiry(now: Date = new Date()): Date {
  return new Date(now.getTime() + INFORMATION_REQUEST_TTL_DAYS * 24 * 60 * 60 * 1000);
}

/** The URL-safe 32-byte token generateResumeToken() produces (43 base64url characters). */
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export function isWellFormedInformationRequestToken(token: string): boolean {
  return TOKEN_PATTERN.test(token);
}
