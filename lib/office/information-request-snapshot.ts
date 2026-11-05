import type { OfficeInformationRequestEntry } from "@/lib/office/information-request-service";

/**
 * The request history of one applicant together with the server time it was
 * read. Server Actions return a fresh one so the page can show the result at
 * once; the newest (by fetchedAt) wins over a late router refresh.
 */
export type OfficeInformationRequestSnapshot = {
  requests: OfficeInformationRequestEntry[];
  fetchedAt: number;
};

/** The result of a successful action, plus the history as it is now (null when it could not be re-read). */
export type WithSnapshot<T> = T extends { success: true } ? T & { snapshot: OfficeInformationRequestSnapshot | null } : T;
