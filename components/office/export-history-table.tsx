"use client";

import { Fragment, useState } from "react";
import Link from "next/link";
import { buildApplicantDetailHref } from "@/lib/office/applicant-navigation";
import { HighlightedName } from "@/components/office/find-in-table";
import { formatApplicantName, formatGermanDateTime } from "@/lib/office/applicant-labels";
import { formatZvooveAttemptStatusLabel } from "@/lib/office/applicant-detail-labels";
import type {
  OfficeExportActivityItem,
  OfficeZvooveExportActivityItem,
} from "@/lib/office/export-history-service";
import type { ZvooveExportAttemptEntry, ZvooveExportAttemptStatus } from "@/lib/office/zvoove-export-history-service";
import { getZvooveExportAttemptDetailsAction } from "@/app/office/(dashboard)/export-history/actions";
import { ZvooveAttemptDetails } from "@/components/office/zvoove-attempt-details";

type ExportHistoryTableProps = {
  items: OfficeExportActivityItem[];
  /** Current page of /office/export-history, so the detail page can return to it. */
  page?: number;
};

type DetailsState =
  | { status: "loading" }
  | { status: "loaded"; attempt: ZvooveExportAttemptEntry }
  | { status: "error"; message: string };

const UNKNOWN_OFFICE_USER_LABEL = "Unbekannt";
const COLUMN_COUNT = 6;

const ZVOOVE_STATUS_STYLES: Record<ZvooveExportAttemptStatus, string> = {
  success: "text-emerald-700",
  already_current: "text-emerald-700",
  pending: "text-orange-700",
  partial_success: "text-orange-700",
  verification_failed: "text-red-600",
  failed: "text-red-600",
};

function formatFieldCount(count: number): string {
  return count === 1 ? "1 Feld" : `${count} Felder`;
}

/** Compact one-line summary for the main table — the full per-document list lives in the inline details. */
function formatDocumentSummary(documents: OfficeZvooveExportActivityItem["documents"]): string {
  if (documents.total === 0) {
    return "keine Dokumente";
  }
  const parts = [`${documents.succeeded}/${documents.total} Dokumente erfolgreich`];
  if (documents.failed > 0) parts.push(`${documents.failed} fehlgeschlagen`);
  if (documents.reconciliationRequired > 0) parts.push(`${documents.reconciliationRequired} Abstimmung erforderlich`);
  return parts.join(", ");
}

/**
 * Global Exportverlauf: ZIP exports and Zvoove export attempts in one
 * list, in the exact order office_list_export_activity returns them.
 * Zvoove rows expand inline; their details are loaded on demand (once
 * per row, then kept) through a branch-checked Server Action and
 * rendered with the same ZvooveAttemptDetails the per-applicant dialog
 * uses.
 */
export function ExportHistoryTable({ items, page = 1 }: ExportHistoryTableProps) {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [details, setDetails] = useState<Record<string, DetailsState>>({});

  async function toggleDetails(entryId: string) {
    const willExpand = !expanded[entryId];
    setExpanded((current) => ({ ...current, [entryId]: willExpand }));
    if (!willExpand || details[entryId]?.status === "loaded" || details[entryId]?.status === "loading") {
      return;
    }

    setDetails((current) => ({ ...current, [entryId]: { status: "loading" } }));
    const result = await getZvooveExportAttemptDetailsAction(entryId);
    setDetails((current) => ({
      ...current,
      [entryId]: result.success ? { status: "loaded", attempt: result.attempt } : { status: "error", message: result.error },
    }));
  }

  return (
    <div className="relative overflow-x-auto rounded-2xl border border-brand-border bg-white">
      <table className="w-full min-w-[900px] text-left text-sm">
        <thead className="border-b border-brand-border bg-brand-bg-secondary text-xs uppercase tracking-wide text-brand-muted">
          <tr>
            <th scope="col" className="px-4 py-3">
              Zeitpunkt
            </th>
            <th scope="col" className="px-4 py-3">
              Typ
            </th>
            <th scope="col" className="px-4 py-3">
              Bewerber:in
            </th>
            <th scope="col" className="px-4 py-3">
              Ergebnis
            </th>
            <th scope="col" className="px-4 py-3">
              Ausgelöst von
            </th>
            <th scope="col" className="px-4 py-3">
              Details
            </th>
          </tr>
        </thead>
        <tbody className="divide-y divide-brand-border">
          {items.map((item) => {
            const applicantName = formatApplicantName(item.firstName, item.lastName);
            const rowKey = `${item.kind}-${item.entryId}`;
            const detailsId = `export-details-${item.entryId}`;
            const isExpanded = item.kind === "zvoove" && expanded[item.entryId] === true;
            const detailsState = details[item.entryId];

            return (
              <Fragment key={rowKey}>
                <tr data-record-id={item.entryId} className="hover:bg-brand-bg-secondary/60">
                  <td className="px-4 py-3 text-brand-muted">{formatGermanDateTime(item.occurredAt)}</td>
                  <td className="px-4 py-3 text-brand-charcoal">{item.kind === "zip" ? "ZIP-Export" : item.scope === "documents_only" ? "zvoove · Dokumente" : "zvoove · Bewerber"}</td>
                  <td className="px-4 py-3 font-medium text-brand-charcoal">
                    <Link
                      href={buildApplicantDetailHref(item.applicantId, { source: "export-history", page })}
                      className="text-brand-pink outline-none hover:underline focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-1"
                    >
                      <HighlightedName text={applicantName} />
                    </Link>
                  </td>
                  <td className="px-4 py-3">
                    {item.kind === "zip" ? (
                      <span className="text-emerald-700">Erstellt</span>
                    ) : (
                      <span className={`font-medium ${ZVOOVE_STATUS_STYLES[item.status]}`}>
                        {formatZvooveAttemptStatusLabel(item.status)}
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-3 text-brand-muted">{item.actorName ?? UNKNOWN_OFFICE_USER_LABEL}</td>
                  <td className="px-4 py-3 text-brand-muted">
                    {item.kind === "zip" ? (
                      <span className="break-all">
                        {item.generatedFilename} · Version {item.exportVersion}
                      </span>
                    ) : (
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                        <span>
                          Personalnr. {item.personalnummer} · {formatFieldCount(item.attemptedFields.length)} ·{" "}
                          {formatDocumentSummary(item.documents)}
                        </span>
                        <button
                          type="button"
                          onClick={() => toggleDetails(item.entryId)}
                          aria-expanded={isExpanded}
                          aria-controls={detailsId}
                          className="text-brand-pink outline-none hover:underline focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-1"
                        >
                          {isExpanded ? "Details ausblenden" : "Details anzeigen"}
                        </button>
                      </div>
                    )}
                  </td>
                </tr>
                {isExpanded && (
                  <tr id={detailsId} className="bg-brand-bg-secondary/40">
                    <td colSpan={COLUMN_COUNT} className="px-4 py-3">
                      {(!detailsState || detailsState.status === "loading") && (
                        <p className="text-xs text-brand-muted" role="status">
                          Details werden geladen…
                        </p>
                      )}
                      {detailsState?.status === "error" && (
                        <p className="text-xs text-red-600" role="alert">
                          {detailsState.message}
                        </p>
                      )}
                      {detailsState?.status === "loaded" && <ZvooveAttemptDetails attempt={detailsState.attempt} />}
                    </td>
                  </tr>
                )}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
