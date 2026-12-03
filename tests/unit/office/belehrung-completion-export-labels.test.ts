import { describe, expect, test } from "vitest";
import {
  COMPLETION_EXPORT_EMPLOYEE_MESSAGE,
  COMPLETION_EXPORT_STATUS_LABELS,
  completionExportDetail,
} from "@/lib/office/belehrung-completion-export-labels";

describe("completion export labels", () => {
  test("the six required statuses read exactly as specified", () => {
    expect(COMPLETION_EXPORT_STATUS_LABELS).toMatchObject({
      pending: "Ausstehend",
      in_flight: "Wird übertragen",
      exported: "Erfolgreich übertragen",
      blocked_employee: "Nicht übertragen – Mitarbeiter:in",
      blocked_identity: "Identitätsprüfung fehlgeschlagen",
      failed: "Übertragung fehlgeschlagen",
    });
  });

  test("the employee block shows the agreed German message", () => {
    expect(COMPLETION_EXPORT_EMPLOYEE_MESSAGE).toBe(
      "Belehrungsnachweis konnte nicht an zvoove übertragen werden. Die Person wird bereits als Mitarbeiter:in geführt. Der automatische Export unterstützt derzeit nur Bewerber:innen.",
    );
    expect(completionExportDetail({ status: "blocked_employee", blockReason: "employee_converted", lastErrorCode: "employee_converted" })).toBe(
      COMPLETION_EXPORT_EMPLOYEE_MESSAGE,
    );
  });

  test("technical failures get a closed German reason, never the raw code or a response text", () => {
    expect(completionExportDetail({ status: "failed", blockReason: null, lastErrorCode: "zvoove_read_failed" })).toContain("zvoove");
    const unknown = completionExportDetail({ status: "failed", blockReason: null, lastErrorCode: "http 500 {\"title\":\"x\"}" });
    expect(unknown).toBe("Technischer Fehler bei der Übertragung.");
    expect(completionExportDetail({ status: "exported", blockReason: null, lastErrorCode: null })).toBeNull();
  });

  test("an uncertain upload says nothing is re-sent", () => {
    expect(completionExportDetail({ status: "reconciliation_required", blockReason: null, lastErrorCode: "uncertain" })).toContain("nichts erneut gesendet");
    expect(completionExportDetail({ status: "manually_resolved", blockReason: "identity_mismatch", lastErrorCode: null })).toContain("nicht an zvoove übertragen");
  });
});
