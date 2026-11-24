import { formatDocumentStatusLabel, formatDocumentTypeLabel } from "@/lib/office/applicant-detail-labels";
import { formatGermanDateTime } from "@/lib/office/applicant-labels";
import type { OfficeApplicantDocumentItem } from "@/lib/office/applicant-detail-service";

/**
 * Document overview of an archived applicant for the Lohn cross-check: type, status and upload time only.
 * No download, review or export control: the files themselves are not reachable from this view.
 */
export function LohnArchivedDocumentsSection({ documents }: { documents: OfficeApplicantDocumentItem[] }) {
  return (
    <section className="flex flex-col gap-3 rounded-xl border border-brand-border bg-white p-4 sm:p-5" aria-labelledby="lohn-archived-documents">
      <h2 id="lohn-archived-documents" className="text-base font-semibold text-brand-charcoal">
        Unterlagen
      </h2>
      {documents.length === 0 ? (
        <p className="text-sm text-brand-muted">Keine Unterlagen vorhanden.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[480px] text-left text-sm">
            <thead className="text-xs uppercase tracking-wide text-brand-muted">
              <tr>
                <th scope="col" className="py-2 pr-4">Unterlage</th>
                <th scope="col" className="py-2 pr-4">Status</th>
                <th scope="col" className="py-2">Hochgeladen</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-brand-border">
              {documents.map((document) => (
                <tr key={`${document.requirementId}-${document.documentId ?? "none"}-${document.side ?? ""}`}>
                  <td className="py-2 pr-4 text-brand-charcoal">{formatDocumentTypeLabel(document.documentType, document.side)}</td>
                  <td className="py-2 pr-4 text-brand-muted">{document.documentId ? formatDocumentStatusLabel(document.status) : "Nicht hochgeladen"}</td>
                  <td className="py-2 text-brand-muted">{document.uploadedAt ? formatGermanDateTime(document.uploadedAt) : "–"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
