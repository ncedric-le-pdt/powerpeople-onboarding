"use client";

import { useRouter } from "next/navigation";
import { ArrowDown, ArrowUp, ArrowUpDown } from "lucide-react";
import { clsx } from "clsx";
import { buildApplicantListHref, type ApplicantListParams } from "@/lib/office/applicant-list-params";
import type { OfficeApplicantSortBy } from "@/lib/office/applicants-list-service";

type SortButtonProps = {
  current: ApplicantListParams;
  column: OfficeApplicantSortBy;
  label: string;
};

/**
 * The one genuinely interactive piece of an otherwise server-rendered
 * table header — clicking navigates (via the URL, so it's still
 * bookmarkable/shareable, same as every other filter/sort/page control
 * on this page), it just does so via router.push() instead of a plain
 * <a> so it can render as a real <button> for the accessible
 * sortable-column-header pattern (WAI-ARIA aria-sort on the parent <th>,
 * a <button> — not a link — for the control itself).
 *
 * Clicking a column that isn't the active sort starts it ascending;
 * clicking the already-active column toggles direction.
 */
export function SortButton({ current, column, label }: SortButtonProps) {
  const router = useRouter();
  const isActive = current.sortBy === column;
  const nextDir = isActive && current.sortDir === "asc" ? "desc" : "asc";

  const Icon = !isActive ? ArrowUpDown : current.sortDir === "asc" ? ArrowUp : ArrowDown;

  return (
    <button
      type="button"
      onClick={() =>
        router.push(buildApplicantListHref(current, { sortBy: column, sortDir: nextDir, page: 1 }))
      }
      className={clsx(
        "inline-flex items-center gap-1 font-medium outline-none transition hover:text-brand-pink focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-1",
        isActive ? "text-brand-charcoal" : "text-brand-muted",
      )}
    >
      {label}
      <Icon className="size-3.5" aria-hidden="true" />
    </button>
  );
}
