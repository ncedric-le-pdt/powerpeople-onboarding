import { describe, expect, test } from "vitest";
import { deriveOshDisplayStatus, OSH_DISPLAY_LABELS } from "@/lib/office/belehrung-osh-status-labels";

describe("deriveOshDisplayStatus", () => {
  test("an unexported training of a zvoove candidate waits for employee creation", () => {
    for (const s of [null, "pending", "failed"] as const) {
      expect(deriveOshDisplayStatus(s, "candidate")).toBe("waiting_for_employee");
    }
    expect(OSH_DISPLAY_LABELS.waiting_for_employee).toBe("Wartet auf Mitarbeiter-Anlage in zvoove");
  });
  test("exported and reconciliation states are never hidden by the candidate deferral", () => {
    expect(deriveOshDisplayStatus("exported", "candidate")).toBe("exported");
    expect(deriveOshDisplayStatus("reconciliation_required", "candidate")).toBe("reconciliation_required");
    // closed by an Administrator: shown as such, whatever the zvoove resource type
    expect(deriveOshDisplayStatus("manually_resolved", "candidate")).toBe("manually_resolved");
    expect(deriveOshDisplayStatus("manually_resolved", "employee")).toBe("manually_resolved");
  });
  test("employee states map one to one", () => {
    expect(deriveOshDisplayStatus(null, "employee")).toBe("not_started");
    expect(deriveOshDisplayStatus("pending", "employee")).toBe("pending");
    expect(deriveOshDisplayStatus("failed", "employee")).toBe("failed");
    expect(deriveOshDisplayStatus("in_flight", "employee")).toBe("in_flight");
  });
});
