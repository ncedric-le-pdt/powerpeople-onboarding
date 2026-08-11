import { DetailSection } from "@/components/office/detail-section";
import {
  displayValue,
  formatDocumentStatusLabel,
  formatDocumentTypeLabel,
} from "@/lib/office/applicant-detail-labels";
import { formatGermanDateTime } from "@/lib/office/applicant-labels";
import type { OfficeApplicantDocumentItem } from "@/lib/office/applicant-detail-service";

type ApplicantDocumentsSectionProps = {
  documents: OfficeApplicantDocumentItem[];
};

// Read-only: no Prüfen/Ablehnen/Ersetzen anfordern/Herunterladen action
// of any kind — those belong to Ticket 5.13.3. Every document_status_enum
// value is spelled out as text (formatDocumentStatusLabel), never
// communicated by badge color alone.
export function ApplicantDocumentsSection({ documents }: ApplicantDocumentsSectionProps) {
  return (
    <DetailSection title="Dokumente">
      {documents.length === 0 ? (
        <p className="text-sm text-brand-muted">
          Für diese:n Bewerber:in liegen noch keine Dokumentanforderungen vor.
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[560px] text-left text-sm">
            <thead className="border-b border-brand-border text-xs uppercase tracking-wide text-brand-muted">
              <tr>
                <th scope="col" className="py-2 pr-4">
                  Dokumenttyp
                </th>
                <th scope="col" className="py-2 pr-4">
                  Erforderlich
                </th>
                <th scope="col" className="py-2 pr-4">
                  Status
                </th>
                <th scope="col" className="py-2 pr-4">
                  Hochgeladen am
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-brand-border">
              {documents.map((document) => (
                <tr key={`${document.requirementId}-${document.documentId ?? "none"}`}>
                  <td className="py-2 pr-4 font-medium text-brand-charcoal">
                    {formatDocumentTypeLabel(document.documentType)}
                  </td>
                  <td className="py-2 pr-4 text-brand-muted">{document.isRequired ? "Ja" : "Nein"}</td>
                  <td className="py-2 pr-4 text-brand-muted">{formatDocumentStatusLabel(document.status)}</td>
                  <td className="py-2 pr-4 text-brand-muted">{formatGermanDateTime(document.uploadedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {documents.some((document) => document.status === "rejected" && document.rejectionReason) && (
            <dl className="mt-3 flex flex-col gap-1.5 border-t border-brand-border pt-3">
              {documents
                .filter((document) => document.status === "rejected" && document.rejectionReason)
                .map((document) => (
                  <div key={document.documentId} className="flex flex-col gap-0.5 text-sm">
                    <dt className="text-brand-muted">
                      Ablehnungsgrund ({formatDocumentTypeLabel(document.documentType)}):
                    </dt>
                    <dd className="text-brand-charcoal">{displayValue(document.rejectionReason)}</dd>
                  </div>
                ))}
            </dl>
          )}
        </div>
      )}
    </DetailSection>
  );
}
