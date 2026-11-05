import type { ReceiptExportState } from "@/lib/receipt/receipt-view";
import { RECONCILIATION_LABEL } from "@/lib/office/document-export-state";

// What Office sees about the Zvoove transfer of the Einreichungsnachweis: pending, transferred,
// failed, uncertain or blocked - never nothing. Pure and client-safe: the gate verdict is computed
// on the server (describeReceiptGate) and passed in.

export type ReceiptGateVerdict = "open" | "existing_kontakt_only" | "not_activated" | "employee_destination_missing" | "test_mode" | "unknown_target";

export type ReceiptTransferKind = "exported" | "pending" | "failed" | "reconciliation_required" | "blocked";

export type ReceiptTransferStatus = {
  kind: ReceiptTransferKind;
  label: string;
  /** What Office should know or do next. */
  detail: string | null;
  tone: "success" | "warning" | "error" | "muted";
};

export function describeReceiptTransferStatus(input: {
  receiptFinalized: boolean;
  exportState: ReceiptExportState;
  gate: ReceiptGateVerdict;
  applicantExported: boolean;
}): ReceiptTransferStatus | null {
  if (!input.receiptFinalized) return null;

  if (input.exportState === "exported") {
    return { kind: "exported", label: "Exportiert", detail: null, tone: "success" };
  }
  if (input.exportState === "reconciliation_required") {
    return {
      kind: "reconciliation_required",
      label: RECONCILIATION_LABEL,
      detail: "Der Nachweis wird nicht automatisch erneut gesendet. Bitte mit zvoove abgleichen.",
      tone: "warning",
    };
  }

  // Not transferred yet (never tried, or a clean failure that may be retried): what stops it?
  if (input.gate === "unknown_target") {
    return {
      kind: "blocked",
      label: "Übertragung blockiert",
      detail: "Der Bewerber ist keinem zvoove-Datensatz zugeordnet.",
      tone: "warning",
    };
  }
  if (input.gate === "employee_destination_missing") {
    return {
      kind: "blocked",
      label: "Übertragung blockiert",
      detail: "Die Ablage des Einreichungsnachweises als gewöhnliche Mitarbeiterdatei ist noch nicht freigegeben (PE-Ziel nicht eingerichtet).",
      tone: "warning",
    };
  }
  if (input.gate === "not_activated") {
    return {
      kind: "blocked",
      label: "Übertragung blockiert",
      detail: "Die Übertragung des Einreichungsnachweises (PE) ist noch nicht aktiviert.",
      tone: "warning",
    };
  }

  const failed = input.exportState === "failed";
  if (input.gate === "test_mode") {
    return {
      kind: failed ? "failed" : "pending",
      label: failed ? "Übertragung fehlgeschlagen" : "Übertragung ausstehend",
      detail: "Testbetrieb: Der Nachweis wird nur für freigegebene Test-Mitarbeiter gesendet.",
      tone: failed ? "error" : "warning",
    };
  }
  if (input.gate === "existing_kontakt_only" && !failed) {
    return {
      kind: "pending",
      label: "Übertragung ausstehend",
      detail:
        "Der Nachweis wird mit dem Export gesendet, sobald der Bewerber in zvoove einen PE-Kontakt hat. Das automatische Anlegen eines PE-Kontakts ist noch nicht freigegeben.",
      tone: "warning",
    };
  }
  if (!input.applicantExported) {
    return {
      kind: failed ? "failed" : "pending",
      label: failed ? "Übertragung fehlgeschlagen" : "Übertragung ausstehend",
      detail: "Der Nachweis wird mit der Übertragung des Bewerbers an zvoove gesendet.",
      tone: failed ? "error" : "warning",
    };
  }
  return {
    kind: failed ? "failed" : "pending",
    label: failed ? "Übertragung fehlgeschlagen" : "Übertragung ausstehend",
    detail: "„Neue Dokumente an zvoove übertragen“ sendet den Nachweis.",
    tone: failed ? "error" : "warning",
  };
}
