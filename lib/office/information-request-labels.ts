import type {
  InformationRequestDeliveryStatus,
  InformationRequestStatus,
} from "@/lib/office/information-request-service";

export const INFORMATION_REQUEST_STATUS_LABELS: Record<InformationRequestStatus, string> = {
  awaiting: "Wartet auf Antwort",
  answered: "Beantwortet – Prüfung offen",
  resolved: "Erledigt",
};

export const INFORMATION_REQUEST_STATUS_STYLES: Record<InformationRequestStatus, string> = {
  awaiting: "bg-orange-100 text-orange-800",
  answered: "bg-purple-100 text-purple-800",
  resolved: "bg-green-100 text-green-800",
};

/** 'sent' means the email provider accepted the message — not that it reached the inbox. */
export const INFORMATION_REQUEST_DELIVERY_LABELS: Record<InformationRequestDeliveryStatus, string> = {
  pending: "E-Mail wird gesendet",
  sent: "E-Mail versendet",
  failed: "E-Mail fehlgeschlagen",
  unknown: "E-Mail-Versand unbestätigt",
};

export const INFORMATION_REQUEST_DELIVERY_STYLES: Record<InformationRequestDeliveryStatus, string> = {
  pending: "bg-gray-100 text-gray-700",
  sent: "bg-blue-100 text-blue-800",
  failed: "bg-red-100 text-red-800",
  unknown: "bg-amber-100 text-amber-800",
};

/** DOM id of one request on the detail page; the Aktualisierungen list links here. */
export function informationRequestAnchorId(requestId: string): string {
  return `informationsanfrage-${requestId}`;
}

export const INFORMATION_REQUESTS_SECTION_ID = "informationsanfragen";
