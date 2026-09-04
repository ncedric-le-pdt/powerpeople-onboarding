import { describe, expect, test } from "vitest";
import {
  createReviewSchema,
  toSubmitReviewPayload,
  type ReviewFormValues,
} from "@/lib/onboarding/review-schema";
import { PRIVACY_NOTICE_VERSION } from "@/lib/config/onboarding-legal";

const validNoDocuments = {
  informationCorrect: true,
  privacyNoticeAcknowledged: true,
  documentAuthenticityConfirmed: false,
};

const validWithDocuments = {
  ...validNoDocuments,
  documentAuthenticityConfirmed: true,
};

describe("createReviewSchema — required declarations", () => {
  test("accepts a fully valid payload (no qualifying document)", () => {
    expect(createReviewSchema(false).safeParse(validNoDocuments).success).toBe(true);
  });

  test.each(["informationCorrect", "privacyNoticeAcknowledged"])(
    "rejects when %s is missing",
    (field) => {
      const rest: Record<string, unknown> = { ...validNoDocuments };
      delete rest[field];
      expect(createReviewSchema(false).safeParse(rest).success).toBe(false);
    },
  );

  test.each(["informationCorrect", "privacyNoticeAcknowledged"])(
    "rejects when %s is false",
    (field) => {
      expect(
        createReviewSchema(false).safeParse({ ...validNoDocuments, [field]: false }).success,
      ).toBe(false);
    },
  );
});

describe("createReviewSchema — documentAuthenticityConfirmed (no qualifying document)", () => {
  const schema = createReviewSchema(false);

  test("false is valid when there is no qualifying document", () => {
    expect(schema.safeParse({ ...validNoDocuments, documentAuthenticityConfirmed: false }).success).toBe(
      true,
    );
  });

  test("true is also valid (not forbidden, just not required)", () => {
    expect(schema.safeParse({ ...validNoDocuments, documentAuthenticityConfirmed: true }).success).toBe(
      true,
    );
  });
});

describe("createReviewSchema — documentAuthenticityConfirmed (qualifying document exists)", () => {
  const schema = createReviewSchema(true);

  test("true is required and valid", () => {
    expect(schema.safeParse(validWithDocuments).success).toBe(true);
  });

  test("false is rejected", () => {
    expect(
      schema.safeParse({ ...validWithDocuments, documentAuthenticityConfirmed: false }).success,
    ).toBe(false);
  });
});

describe("createReviewSchema — extra-field behavior", () => {
  test("unrecognized extra keys are silently stripped, not rejected", () => {
    const result = createReviewSchema(false).safeParse({
      ...validNoDocuments,
      unexpectedField: "anything",
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).not.toHaveProperty("unexpectedField");
    }
  });
});

describe("toSubmitReviewPayload", () => {
  const values: ReviewFormValues = validWithDocuments;

  test("forces documentAuthenticityConfirmed to false when there is no qualifying document, even if the form value was true", () => {
    const payload = toSubmitReviewPayload(values, false);
    expect(payload.documentAuthenticityConfirmed).toBe(false);
  });

  test("preserves documentAuthenticityConfirmed when a qualifying document exists", () => {
    const payload = toSubmitReviewPayload(values, true);
    expect(payload.documentAuthenticityConfirmed).toBe(true);
  });

  test("always attaches the current privacyNoticeVersion from server config, never from form values", () => {
    const payload = toSubmitReviewPayload(values, true);
    expect(payload.privacyNoticeVersion).toBe(PRIVACY_NOTICE_VERSION);
  });

  test("the active privacyNoticeVersion is the real supplied document's version, not the old draft placeholder", () => {
    expect(PRIVACY_NOTICE_VERSION).toBe("2026-09-04-v1");
    expect(PRIVACY_NOTICE_VERSION).not.toBe("draft-v1");
  });

  test("passes the other two declarations through unchanged", () => {
    const payload = toSubmitReviewPayload(values, true);
    expect(payload.informationCorrect).toBe(true);
    expect(payload.privacyNoticeAcknowledged).toBe(true);
  });
});

describe("submission with no documents is a schema-level non-issue", () => {
  // This schema has no document-completeness rule at all — it only
  // conditions documentAuthenticityConfirmed on hasQualifyingDocument.
  // A fully valid submission with zero documents (hasQualifyingDocument
  // = false) is accepted; nothing here invents a "documents required to
  // submit" rule that the current schema does not implement. Real
  // document/required-field completeness enforcement happens in the
  // submit_applicant_onboarding RPC (Ticket 5.12.3's scope), not here.
  test("a payload with no documents and documentAuthenticityConfirmed=false is valid", () => {
    expect(createReviewSchema(false).safeParse(validNoDocuments).success).toBe(true);
  });
});
