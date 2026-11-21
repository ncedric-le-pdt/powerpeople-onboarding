import { formatGermanDateTime } from "@/lib/office/applicant-labels";
import type { ArchivedApplicantItem } from "@/lib/office/archive-service";
import { describeOpenIssue, describeReviewStatus } from "@/lib/office/archive-labels";
import { DOCUMENT_REQUIREMENT_DEFINITIONS } from "@/lib/onboarding/document-requirements";

function documentLabel(documentType: string): string {
  return DOCUMENT_REQUIREMENT_DEFINITIONS.find((d) => d.documentType === documentType)?.label ?? documentType;
}

/** The unresolved documents / answered information requests of an archived applicant. */
export function OpenIssuesList({ issues }: { issues: ArchivedApplicantItem["openIssues"] }) {
  if (issues.length === 0) {
    return <span className="text-brand-muted">Keine offenen Unterlagen</span>;
  }
  return (
    <ul className="flex flex-col gap-1">
      {issues.map((issue, index) => (
        <li key={`${issue.source}-${issue.documentType ?? "request"}-${index}`} className="text-sm text-brand-charcoal">
          {describeOpenIssue(issue, documentLabel)}
        </li>
      ))}
    </ul>
  );
}

/** Completed retention reviews (history, including earlier archive periods), inspectable from the Archiv table. */
export function ReviewHistory({ history }: { history: ArchivedApplicantItem["reviewHistory"] }) {
  if (history.length === 0) return null;
  return (
    <details className="mt-1 text-xs text-brand-muted">
      <summary className="cursor-pointer font-medium text-brand-pink">Abgeschlossene Prüfungen ({history.length})</summary>
      <ul className="mt-1 flex flex-col gap-2">
        {history.map((review) => (
          <li key={`${review.periodArchivedAt}-${review.status}`}>
            <span className="font-medium text-brand-charcoal">{describeReviewStatus(review.status)}</span>
            {review.resolvedAt ? ` · ${formatGermanDateTime(review.resolvedAt)}` : ""}
            {review.resolutionKind === "system" ? " · automatisch" : review.resolvedByName ? ` · ${review.resolvedByName}` : ""}
            {review.note ? <span className="block">„{review.note}“</span> : null}
            {review.issues.length > 0 ? (
              <span className="block">
                Offen waren: {review.issues.map((issue) => describeOpenIssue(issue, documentLabel)).join("; ")}
              </span>
            ) : null}
          </li>
        ))}
      </ul>
    </details>
  );
}
