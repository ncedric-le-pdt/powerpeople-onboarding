/**
 * Where a table row links to. A plain, serializable value (not a function) so server pages can hand it to the
 * client-rendered Löschprüfung table. Office rows open the Office detail page, Lohn rows the Lohn archive detail.
 */
export type ArchiveDetailLink = { base: string; suffix?: string };

export const OFFICE_ARCHIVE_DETAIL_LINK: ArchiveDetailLink = { base: "/office/applicants", suffix: "?from=archive" };
export const LOHN_ARCHIVE_DETAIL_LINK: ArchiveDetailLink = { base: "/lohn/archive" };

export function archiveDetailHref(link: ArchiveDetailLink, applicantId: string): string {
  return `${link.base}/${applicantId}${link.suffix ?? ""}`;
}
