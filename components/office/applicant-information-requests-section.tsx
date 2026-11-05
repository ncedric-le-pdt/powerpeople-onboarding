import clsx from "clsx";
import { DetailSection } from "@/components/office/detail-section";
import {
  NewInformationRequestButton,
  ResendInformationRequestButton,
  ResolveInformationRequestButton,
} from "@/components/office/information-request-controls";
import { formatGermanDateTime } from "@/lib/office/applicant-labels";
import {
  INFORMATION_REQUESTS_SECTION_ID,
  INFORMATION_REQUEST_DELIVERY_LABELS,
  INFORMATION_REQUEST_DELIVERY_STYLES,
  INFORMATION_REQUEST_STATUS_LABELS,
  INFORMATION_REQUEST_STATUS_STYLES,
  informationRequestAnchorId,
} from "@/lib/office/information-request-labels";
import type { OfficeInformationRequestEntry } from "@/lib/office/information-request-service";

type ApplicantInformationRequestsSectionProps = {
  applicantId: string;
  requests: OfficeInformationRequestEntry[];
  /** Only a submitted applicant can receive a request. */
  canRequest: boolean;
};

const BADGE = "inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium";

/**
 * "Informationsanfragen": every request Office sent, its answer and status,
 * newest first, history never removed. Awaiting = no answer yet; answered =
 * the applicant answered and Office still has to review it; resolved = Office
 * marked it resolved. An answer never resolves a request by itself.
 * Each request has a stable DOM id so the Aktualisierung list can link
 * straight to it (:target highlights it).
 */
export function ApplicantInformationRequestsSection({
  applicantId,
  requests,
  canRequest,
}: ApplicantInformationRequestsSectionProps) {
  return (
    <div id={INFORMATION_REQUESTS_SECTION_ID} className="scroll-mt-24">
      <DetailSection
        title="Informationsanfragen"
        headerAction={canRequest ? <NewInformationRequestButton applicantId={applicantId} /> : undefined}
      >
        {requests.length === 0 ? (
          <p className="text-sm text-brand-muted">Es wurden noch keine Informationen angefordert.</p>
        ) : (
          <ul className="flex flex-col gap-4">
            {requests.map((request) => (
              <li
                key={request.requestId}
                id={informationRequestAnchorId(request.requestId)}
                className="scroll-mt-24 rounded-lg border border-brand-border p-4 target:ring-2 target:ring-brand-pink"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className={clsx(BADGE, INFORMATION_REQUEST_STATUS_STYLES[request.status])}>
                    {INFORMATION_REQUEST_STATUS_LABELS[request.status]}
                  </span>
                  <span className={clsx(BADGE, INFORMATION_REQUEST_DELIVERY_STYLES[request.deliveryStatus])}>
                    {INFORMATION_REQUEST_DELIVERY_LABELS[request.deliveryStatus]}
                  </span>
                  {request.linkExpired && request.status === "awaiting" && (
                    <span className={clsx(BADGE, "bg-gray-100 text-gray-700")}>Link abgelaufen</span>
                  )}
                </div>

                <p className="mt-2 text-xs text-brand-muted">
                  Angefragt am {formatGermanDateTime(request.createdAt)}
                  {request.requestedByName ? ` von ${request.requestedByName}` : ""} an {request.recipientEmail}
                  {request.deliveryAttempts > 1 ? ` · ${request.deliveryAttempts} Versandversuche` : ""}
                </p>

                <h3 className="mt-3 text-xs font-medium uppercase tracking-wide text-brand-muted">Anfrage</h3>
                <p className="mt-1 whitespace-pre-wrap break-words text-sm text-brand-charcoal">{request.message}</p>

                <h3 className="mt-3 text-xs font-medium uppercase tracking-wide text-brand-muted">
                  Antwort{request.answeredAt ? ` (${formatGermanDateTime(request.answeredAt)})` : ""}
                </h3>
                {request.answer ? (
                  <p className="mt-1 whitespace-pre-wrap break-words rounded-lg bg-brand-bg-secondary p-3 text-sm text-brand-charcoal">
                    {request.answer}
                  </p>
                ) : (
                  <p className="mt-1 text-sm text-brand-muted">Noch keine Antwort.</p>
                )}

                {request.resolvedAt && (
                  <p className="mt-3 text-xs text-brand-muted">
                    Erledigt am {formatGermanDateTime(request.resolvedAt)}
                    {request.resolvedByName ? ` von ${request.resolvedByName}` : ""}
                  </p>
                )}

                {request.status === "answered" && (
                  <div className="mt-3">
                    <ResolveInformationRequestButton applicantId={applicantId} requestId={request.requestId} />
                  </div>
                )}
                {request.status === "awaiting" &&
                  (request.deliveryStatus === "failed" || request.deliveryStatus === "unknown") && (
                    <div className="mt-3">
                      <ResendInformationRequestButton applicantId={applicantId} requestId={request.requestId} />
                    </div>
                  )}
              </li>
            ))}
          </ul>
        )}
      </DetailSection>
    </div>
  );
}
