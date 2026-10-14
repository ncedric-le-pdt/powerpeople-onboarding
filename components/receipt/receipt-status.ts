import type { SubmissionReceiptView } from "@/lib/receipt/receipt-view";

export type ReceiptStatusDisplay = { label: string; detail: string | null; tone: "success" | "warning" | "error" | "muted" };

/** The visible status of the receipt as a presentation rule over the database state (shared by Office and Lohn). */
export function describeReceiptStatus(view: SubmissionReceiptView): ReceiptStatusDisplay {
  switch (view.state) {
    case "finalized":
      return {
        label: "Verfügbar",
        detail: null,
        tone: "success",
      };
    case "failed":
      return {
        label: "Erstellung fehlgeschlagen",
        detail: "Der Nachweis konnte noch nicht erstellt werden. Die Einreichung ist davon nicht betroffen.",
        tone: "error",
      };
    case "generating":
      return view.leaseExpired
        ? { label: "Erstellung unterbrochen", detail: "Die Erstellung wurde unterbrochen und kann erneut gestartet werden.", tone: "warning" }
        : { label: "Wird erstellt", detail: null, tone: "warning" };
    case "pending":
      return { label: "Wird erstellt", detail: "Die Erstellung ist vorgemerkt.", tone: "warning" };
    case "not_available":
      return {
        label: "Nicht verfügbar",
        detail: "Diese Einreichung erfolgte vor Einführung des Nachweises; es wird kein Nachweis nachträglich erzeugt.",
        tone: "muted",
      };
  }
}

export const RECEIPT_TONE_STYLES = {
  success: "text-emerald-700",
  warning: "text-orange-700",
  error: "text-red-600",
  muted: "text-brand-muted",
} as const;

/** Office may start (or restart) generation unless the receipt is finalized, unavailable or in a live attempt. */
export function canRetryReceipt(view: SubmissionReceiptView): boolean {
  return view.state === "pending" || view.state === "failed" || (view.state === "generating" && view.leaseExpired);
}
