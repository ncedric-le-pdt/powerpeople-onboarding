import { describe, expect, test } from "vitest";
import {
  candidateContactCreateResponseSchema,
  candidateContactFileListSchema,
  candidateContactListSchema,
  uploadCandidateContactFileResponseSchema,
} from "@/lib/zvoove/outbound/schemas/candidate-contact";

describe("candidate-contact schemas — Ticket T11", () => {
  test("candidateContactListSchema parses the real GET /v1/candidates/{id}/contacts shape", () => {
    const result = candidateContactListSchema.safeParse([{ id: 5, contactTypeId: "PA", subject: "ignored" }]);
    expect(result.success).toBe(true);
  });

  test("candidateContactCreateResponseSchema parses the v2 bare-integer create response", () => {
    expect(candidateContactCreateResponseSchema.safeParse(7).success).toBe(true);
    expect(candidateContactCreateResponseSchema.safeParse([7]).success).toBe(false);
    expect(candidateContactCreateResponseSchema.safeParse("7").success).toBe(false);
  });

  test("candidateContactFileListSchema requires contactId/contactDbId — the v2 files endpoint's own identifier pair", () => {
    expect(candidateContactFileListSchema.safeParse([{ contactId: 5, contactDbId: 0 }]).success).toBe(true);
    expect(candidateContactFileListSchema.safeParse([{ name: "file.txt" }]).success).toBe(false);
  });

  test("uploadCandidateContactFileResponseSchema requires contactId/contactDbId", () => {
    expect(uploadCandidateContactFileResponseSchema.safeParse({ contactId: 5, contactDbId: 0, personalContactId: 3 }).success).toBe(true);
    expect(uploadCandidateContactFileResponseSchema.safeParse({}).success).toBe(false);
  });
});
