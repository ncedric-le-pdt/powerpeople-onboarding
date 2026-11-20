import { describe, expect, test } from "vitest";
import { derivePeDisplayStatus, PE_DISPLAY_LABELS } from "@/lib/office/belehrung-pe-status-labels";

describe("derivePeDisplayStatus (BEL-P9)", () => {
  test("no ledger row = not queued (before the cutoff or not yet enqueued)", () => {
    expect(derivePeDisplayStatus(null, null, "employee")).toBe("not_queued");
  });
  test("terminal and in-progress ledger states win over the candidate wait", () => {
    expect(derivePeDisplayStatus("exported", null, "candidate")).toBe("exported");
    expect(derivePeDisplayStatus("reconciliation_required", null, "candidate")).toBe("reconciliation_required");
    expect(derivePeDisplayStatus("in_flight", null, "candidate")).toBe("in_flight");
  });
  test("a still-candidate person waits, however the row looks", () => {
    expect(derivePeDisplayStatus("pending", null, "candidate")).toBe("waiting_for_employee");
    expect(derivePeDisplayStatus("failed", null, "candidate")).toBe("waiting_for_employee");
  });
  test.each(["identity_mismatch", "identity_unverified", "identity_name_match_unconfirmed", "identity_unresolvable"])(
    "the shared resolver's block reason %s shows as an identity block",
    (reason) => {
      expect(derivePeDisplayStatus("pending", reason, "employee")).toBe("blocked_identity");
    },
  );
  test("a pending row shows its closed block reason", () => {
    expect(derivePeDisplayStatus("pending", "identity_not_matching", "employee")).toBe("blocked_identity");
    expect(derivePeDisplayStatus("pending", "employee_unresolved", "employee")).toBe("blocked_identity");
    expect(derivePeDisplayStatus("pending", "identity_transition_evidence_required", "employee")).toBe("blocked_transition");
    expect(derivePeDisplayStatus("pending", "file_too_large", "employee")).toBe("blocked_document");
    expect(derivePeDisplayStatus("pending", null, "employee")).toBe("pending");
  });
  test("failed (certainly not written) is shown as retrying", () => {
    expect(derivePeDisplayStatus("failed", null, "employee")).toBe("failed");
  });
  test("every state has a German label", () => {
    for (const label of Object.values(PE_DISPLAY_LABELS)) expect(label.length).toBeGreaterThan(10);
  });
});
