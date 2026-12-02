import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";

// The application reads submission snapshots only through the claim-bound reader. The older
// reader (by applicant id) must not be called from application code; it stays in the database only
// until its grant is revoked by the follow-up migration.

const read = (relative: string) => readFileSync(path.join(process.cwd(), relative), "utf8");

describe("snapshot reader binding", () => {
  test("receipt-service reads evidence through get_submission_evidence_for_claim only", () => {
    const source = read("lib/receipt/receipt-service.ts");
    expect(source).toContain('"get_submission_evidence_for_claim"');
    expect(source).not.toContain("get_applicant_submission_for_receipt");
  });

  test("no application code outside the receipt service calls a snapshot reader", () => {
    for (const file of [
      "lib/office/submission-receipt-service.ts",
      "lib/lohn/submission-receipt-service.ts",
      "app/office/(dashboard)/applicants/[applicantId]/actions.ts",
      "app/onboarding/[resumeTokenId]/review/actions.ts",
    ]) {
      const source = read(file);
      expect(source).not.toContain("get_applicant_submission_for_receipt");
      expect(source).not.toContain("get_submission_evidence_for_claim");
    }
  });
});
