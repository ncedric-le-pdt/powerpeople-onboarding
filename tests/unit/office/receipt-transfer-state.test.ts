import { describe, expect, test } from "vitest";
import { describeReceiptTransferStatus, type ReceiptGateVerdict } from "@/lib/office/receipt-transfer-state";

const base = { receiptFinalized: true, exportState: "not_exported" as const, gate: "open" as ReceiptGateVerdict, applicantExported: true };

describe("describeReceiptTransferStatus", () => {
  test("a receipt that is not finalized has no transfer status", () => {
    expect(describeReceiptTransferStatus({ ...base, receiptFinalized: false })).toBeNull();
  });

  test("success", () => {
    expect(describeReceiptTransferStatus({ ...base, exportState: "exported" })).toMatchObject({ kind: "exported", tone: "success" });
  });

  test("success wins over a closed gate: a receipt that is already in zvoove stays shown as transferred", () => {
    expect(describeReceiptTransferStatus({ ...base, exportState: "exported", gate: "not_activated" })).toMatchObject({ kind: "exported" });
  });

  test("uncertain is its own state, never retried automatically", () => {
    const status = describeReceiptTransferStatus({ ...base, exportState: "reconciliation_required" });
    expect(status).toMatchObject({ kind: "reconciliation_required", tone: "warning" });
    expect(status?.detail).toMatch(/nicht automatisch erneut/);
  });

  test.each([
    ["not_activated", /noch nicht aktiviert/],
    ["employee_destination_missing", /PE-Ziel nicht eingerichtet/],
    ["unknown_target", /keinem zvoove-Datensatz/],
  ] as const)("blocked: %s", (gate, detail) => {
    for (const exportState of ["not_exported", "failed"] as const) {
      const status = describeReceiptTransferStatus({ ...base, gate, exportState });
      expect(status).toMatchObject({ kind: "blocked", tone: "warning" });
      expect(status?.detail).toMatch(detail);
    }
  });

  test("pending, applicant exported: the transfer action sends it", () => {
    const status = describeReceiptTransferStatus(base);
    expect(status).toMatchObject({ kind: "pending" });
    expect(status?.detail).toMatch(/Neue Dokumente an zvoove übertragen/);
  });

  test("pending, applicant not exported: goes with the applicant's export", () => {
    expect(describeReceiptTransferStatus({ ...base, applicantExported: false })?.detail).toMatch(/mit der Übertragung des Bewerbers/);
  });

  test("failed is retryable and says so with an error tone", () => {
    expect(describeReceiptTransferStatus({ ...base, exportState: "failed" })).toMatchObject({ kind: "failed", tone: "error" });
  });

  test("no text contains an identifier, path, checksum or raw code", () => {
    for (const gate of ["open", "existing_kontakt_only", "not_activated", "employee_destination_missing", "test_mode", "unknown_target"] as const) {
      for (const exportState of ["not_exported", "exported", "failed", "reconciliation_required"] as const) {
        const text = JSON.stringify(describeReceiptTransferStatus({ ...base, gate, exportState }));
        expect(text).not.toMatch(/sha256|storage|zvoove_|errorCode|\d{6,}/i);
      }
    }
  });
});

describe("existing_kontakt_only: the gate is open but a new PE Kontakt may not be created yet", () => {
  test("a not-yet-transferred receipt is pending with an actionable explanation, whether or not the applicant was exported", () => {
    for (const applicantExported of [true, false]) {
      const status = describeReceiptTransferStatus({ ...base, gate: "existing_kontakt_only", applicantExported });
      expect(status).toMatchObject({ kind: "pending", label: "Übertragung ausstehend" });
      expect(status?.detail).toContain("PE-Kontakt");
    }
  });

  test("a transferred receipt still shows as exported, and an uncertain one still needs reconciliation", () => {
    expect(describeReceiptTransferStatus({ ...base, gate: "existing_kontakt_only", exportState: "exported" })).toMatchObject({ kind: "exported" });
    expect(describeReceiptTransferStatus({ ...base, gate: "existing_kontakt_only", exportState: "reconciliation_required" })).toMatchObject({
      kind: "reconciliation_required",
    });
  });
});
