import { describe, expect, test } from "vitest";
import { isUncheckedReviewDocument } from "@/lib/lohn/document-review-state";

const UNCHECKED = {
  isCurrent: true,
  status: "verified" as const,
  exportedAt: "2026-10-01T12:00:00Z",
  lohnDecision: null,
  isAcknowledged: false,
};

describe("isUncheckedReviewDocument (mirror of the 'unchecked' state of internal_lohn_review_document_set)", () => {
  test("current, verified, exported, undecided, not acknowledged", () => {
    expect(isUncheckedReviewDocument(UNCHECKED)).toBe(true);
  });

  test.each([
    ["accepted", { lohnDecision: "accepted" as const }],
    ["Lohn-rejected", { lohnDecision: "rejected" as const }],
    ["grandfathered (acknowledged, no decision)", { isAcknowledged: true }],
    ["not Office-verified", { status: "uploaded" as const }],
    ["Office-rejected", { status: "rejected" as const }],
    ["not exported", { exportedAt: null }],
    ["superseded", { status: "superseded" as const, isCurrent: false }],
  ])("%s is not unchecked", (_label, patch) => {
    expect(isUncheckedReviewDocument({ ...UNCHECKED, ...patch })).toBe(false);
  });
});
