import { beforeEach, describe, expect, test, vi } from "vitest";

// review-service.ts is "server-only" and reads through profile-service,
// document-service and the admin client — all mocked here so only the
// display-row construction (Ticket P1-A2: Sozialversicherungsnummer
// masking) is exercised.
vi.mock("server-only", () => ({}));

const { loadBankDetailsDraftMock, loadPersonalDataDraftMock, allNullDraft } = vi.hoisted(() => ({
  loadBankDetailsDraftMock: vi.fn(),
  loadPersonalDataDraftMock: vi.fn(),
  // Every other section's fields are irrelevant here — an "all fields
  // NULL" draft, exactly like a freshly created applicant's.
  allNullDraft: (overrides: Record<string, unknown> = {}) =>
    new Proxy(overrides, {
      get: (target, key) => (key in target ? target[key as string] : null),
    }),
}));

vi.mock("@/lib/applicants/profile-service", () => ({
  loadPersonalDataDraft: loadPersonalDataDraftMock,
  loadAddressDraft: vi.fn(async () => allNullDraft()),
  loadEmploymentDraft: vi.fn(async () => allNullDraft()),
  loadBankDetailsDraft: loadBankDetailsDraftMock,
  loadAdditionalInfoDraft: vi.fn(async () => allNullDraft({ isEuCitizen: true })),
}));

vi.mock("@/lib/applicants/document-service", () => ({
  loadApplicantDocumentsDraft: vi.fn(async () => ({ requirements: [], documents: [] })),
}));

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: (table: string) => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () =>
            table === "applicants"
              ? {
                  data: { email: "applicant@example.invalid", status: "in_progress", submitted_at: null, completed_at: null },
                  error: null,
                }
              : {
                  data: {
                    information_correct: false,
                    privacy_notice_acknowledged: false,
                    document_authenticity_confirmed: false,
                    privacy_notice_version: null,
                    declarations_confirmed_at: null,
                  },
                  error: null,
                },
        }),
      }),
    }),
  }),
}));

import { loadReviewDraft } from "@/lib/applicants/review-service";

const APPLICANT_ID = "11111111-1111-4111-8111-111111111111";
const RESUME_TOKEN_ID = "22222222-2222-4222-8222-222222222222";
const SOCIAL_SECURITY_NUMBER = "65170839J003";

async function loadBankTaxRows() {
  const draft = await loadReviewDraft(APPLICANT_ID, RESUME_TOKEN_ID);
  if (!draft) throw new Error("expected a review draft");
  const section = draft.sections.find((candidate) => candidate.id === "bank-tax");
  if (!section) throw new Error("expected a bank-tax section");
  return { draft, rows: section.rows };
}

describe("loadReviewDraft — Sozialversicherungsnummer (Ticket P1-A2)", () => {
  beforeEach(() => {
    loadBankDetailsDraftMock.mockReset();
    loadPersonalDataDraftMock.mockResolvedValue(allNullDraft());
  });

  test("a supplied value is shown masked, directly after Steuer-ID", async () => {
    loadBankDetailsDraftMock.mockResolvedValue({
      accountHolder: "Max Mustermann",
      iban: "DE89370400440532013000",
      taxId: null,
      socialSecurityNumber: SOCIAL_SECURITY_NUMBER,
    });

    const { draft, rows } = await loadBankTaxRows();

    expect(rows.map((row) => row.label)).toEqual([
      "Kontoinhaber",
      "IBAN",
      "Steuer-ID",
      "Sozialversicherungsnummer",
    ]);
    expect(rows[3].value).toBe("••••••••J003");
    expect(JSON.stringify(draft)).not.toContain(SOCIAL_SECURITY_NUMBER);
  });

  test("a missing value (NULL, e.g. an existing applicant) shows the placeholder", async () => {
    loadBankDetailsDraftMock.mockResolvedValue({
      accountHolder: "Max Mustermann",
      iban: "DE89370400440532013000",
      taxId: null,
      socialSecurityNumber: null,
    });

    const { rows } = await loadBankTaxRows();

    expect(rows.find((row) => row.label === "Sozialversicherungsnummer")?.value).toBe("–");
  });
});

describe("loadReviewDraft — Anrede (Ticket #79)", () => {
  async function personalRows(salutation: string | null) {
    loadPersonalDataDraftMock.mockResolvedValue(allNullDraft({ salutation }));
    const draft = await loadReviewDraft(APPLICANT_ID, RESUME_TOKEN_ID);
    if (!draft) throw new Error("expected a review draft");
    const section = draft.sections.find((candidate) => candidate.id === "personal-data");
    if (!section) throw new Error("expected a personal-data section");
    return section.rows;
  }

  test.each(["Herr", "Frau"])("shows the stored Anrede %s", async (value) => {
    const rows = await personalRows(value);
    expect(rows).toContainEqual({ label: "Anrede", value });
  });

  test("an applicant without Anrede (pre-feature) renders the placeholder, not an invented value", async () => {
    const rows = await personalRows(null);
    expect(rows).toContainEqual({ label: "Anrede", value: "–" });
  });
});
