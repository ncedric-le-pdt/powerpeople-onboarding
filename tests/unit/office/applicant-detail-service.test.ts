import { beforeEach, describe, expect, test, vi } from "vitest";
import { getOfficeApplicantDetail } from "@/lib/office/applicant-detail-service";

// Pure unit test — both RPC calls are mocked, never real. "server-only"
// is neutralized only because the real package throws unconditionally
// on import outside a Next.js server-bundle context (see
// tests/unit/office/applicants-list-service.test.ts's identical
// comment for the full reasoning); "@/lib/supabase/admin" is mocked so
// createAdminClient() never reads real Supabase credentials or opens
// any real network connection.
const { rpcMock } = vi.hoisted(() => ({ rpcMock: vi.fn() }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({ rpc: rpcMock }),
}));

const APPLICANT_ID = "11111111-1111-1111-1111-111111111111";

const FULL_DETAIL_ROW = {
  applicant_id: APPLICANT_ID,
  status: "in_progress",
  current_step: 3,
  progress_percentage: 40,
  last_activity_at: "2026-08-01T00:00:00Z",
  created_at: "2026-07-01T00:00:00Z",
  submitted_at: null,
  completed_at: null,

  first_name: "Anna",
  last_name: "Muster",
  date_of_birth: "1990-05-15",
  place_of_birth: "Berlin",
  country_of_birth: "Deutschland",
  nationality: "Deutschland",
  gender: "Weiblich",
  marital_status: "Ledig",

  email: "anna@example.invalid",
  contact_phone: "+49 151 23456789",
  street: "Musterstraße",
  house_number: "12a",
  address_addition: null,
  postal_code: "10115",
  city: "Berlin",
  country: "Deutschland",

  current_status: "employed",
  other_current_status: null,
  preferred_employment_type: "full_time",
  desired_start_date: "2027-01-01",
  weekly_hours: "40",
  employment_priority: "primary",
  has_secondary_employment: false,
  secondary_employment_type: null,
  secondary_employment_other: null,
  apprenticeship_company_name: null,

  account_holder: "Anna Muster",
  iban: "DE89370400440532013000",
  tax_id: "12345678901",

  insurance_type: "gesetzlich",
  insurance_status: "self",
  provider_name: "AOK",
  is_eu_citizen: true,
  has_residence_permit: null,
  has_work_permit: null,
  permit_valid_until: null,

  information_correct: false,
  privacy_notice_acknowledged: false,
  document_authenticity_confirmed: false,
  privacy_notice_version: null,
  declarations_confirmed_at: null,
};

function mockRpcResponses(options: {
  detail?: { data?: unknown; error?: unknown };
  documents?: { data?: unknown; error?: unknown };
}) {
  rpcMock.mockImplementation((name: string) => {
    if (name === "office_get_applicant_detail") {
      return Promise.resolve({ data: options.detail?.data ?? null, error: options.detail?.error ?? null });
    }
    if (name === "office_get_applicant_documents") {
      return Promise.resolve({ data: options.documents?.data ?? [], error: options.documents?.error ?? null });
    }
    throw new Error(`unexpected RPC name in test mock: ${name}`);
  });
}

describe("getOfficeApplicantDetail", () => {
  beforeEach(() => {
    rpcMock.mockReset();
  });

  test("a populated response maps every field to the camelCase DTO", async () => {
    mockRpcResponses({ detail: { data: [FULL_DETAIL_ROW] }, documents: { data: [] } });

    const result = await getOfficeApplicantDetail(APPLICANT_ID);

    expect(result.status).toBe("found");
    if (result.status !== "found") throw new Error("expected found");
    expect(result.detail.applicantId).toBe(APPLICANT_ID);
    expect(result.detail.firstName).toBe("Anna");
    expect(result.detail.lastName).toBe("Muster");
    expect(result.detail.contactPhone).toBe("+49 151 23456789");
    expect(result.detail.currentStatus).toBe("employed");
    expect(result.detail.accountHolder).toBe("Anna Muster");
    expect(result.detail.weeklyHours).toBe("40");
    expect(result.detail.insuranceType).toBe("gesetzlich");
  });

  test("null values throughout the row are mapped as null, not coerced or dropped", async () => {
    const row = { ...FULL_DETAIL_ROW, first_name: null, last_name: null, contact_phone: null, street: null };
    mockRpcResponses({ detail: { data: [row] }, documents: { data: [] } });

    const result = await getOfficeApplicantDetail(APPLICANT_ID);

    expect(result.status).toBe("found");
    if (result.status !== "found") throw new Error("expected found");
    expect(result.detail.firstName).toBeNull();
    expect(result.detail.lastName).toBeNull();
    expect(result.detail.contactPhone).toBeNull();
    expect(result.detail.street).toBeNull();
  });

  test("IBAN is masked — the raw value never appears on the DTO", async () => {
    mockRpcResponses({ detail: { data: [FULL_DETAIL_ROW] }, documents: { data: [] } });

    const result = await getOfficeApplicantDetail(APPLICANT_ID);

    expect(result.status).toBe("found");
    if (result.status !== "found") throw new Error("expected found");
    expect(result.detail.ibanMasked).toBe("••••••••••••••••••3000");
    expect(result.detail.ibanMasked).not.toContain("DE89370400440532013000");
    expect(JSON.stringify(result.detail)).not.toContain("DE89370400440532013000");
  });

  test("Steuer-ID is masked — the raw value never appears on the DTO", async () => {
    mockRpcResponses({ detail: { data: [FULL_DETAIL_ROW] }, documents: { data: [] } });

    const result = await getOfficeApplicantDetail(APPLICANT_ID);

    expect(result.status).toBe("found");
    if (result.status !== "found") throw new Error("expected found");
    expect(result.detail.taxIdMasked).toBe("•••••••8901");
    expect(JSON.stringify(result.detail)).not.toContain("12345678901");
  });

  test("a null IBAN/Steuer-ID masks to the em-dash placeholder, not an error", async () => {
    const row = { ...FULL_DETAIL_ROW, iban: null, tax_id: null };
    mockRpcResponses({ detail: { data: [row] }, documents: { data: [] } });

    const result = await getOfficeApplicantDetail(APPLICANT_ID);

    expect(result.status).toBe("found");
    if (result.status !== "found") throw new Error("expected found");
    expect(result.detail.ibanMasked).toBe("–");
    expect(result.detail.taxIdMasked).toBe("–");
  });

  test("the DTO never exposes raw iban/tax_id keys or any token/security field", async () => {
    mockRpcResponses({ detail: { data: [FULL_DETAIL_ROW] }, documents: { data: [] } });

    const result = await getOfficeApplicantDetail(APPLICANT_ID);

    expect(result.status).toBe("found");
    if (result.status !== "found") throw new Error("expected found");
    const keys = Object.keys(result.detail);
    expect(keys).not.toContain("iban");
    expect(keys).not.toContain("taxId");
    expect(keys).not.toContain("tax_id");
    expect(keys).not.toContain("resumeTokenHash");
    expect(keys).not.toContain("resumeTokenId");
    expect(keys).not.toContain("storagePath");
  });

  test("a P0002 (not found) error resolves to { status: 'not_found' } — it never throws", async () => {
    mockRpcResponses({ detail: { error: { code: "P0002", message: "applicant not found for ..." } } });

    const result = await getOfficeApplicantDetail(APPLICANT_ID);

    expect(result).toEqual({ status: "not_found" });
  });

  test("a non-P0002 RPC error throws a generic Error without leaking the raw detail", async () => {
    mockRpcResponses({
      detail: { error: { code: "XXYYY", message: "internal database detail that must not leak" } },
    });

    let thrown: unknown;
    try {
      await getOfficeApplicantDetail(APPLICANT_ID);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).not.toContain("internal database detail");
  });

  test("a malformed detail response (zero rows) throws rather than becoming an empty result", async () => {
    mockRpcResponses({ detail: { data: [] }, documents: { data: [] } });

    await expect(getOfficeApplicantDetail(APPLICANT_ID)).rejects.toThrow();
  });

  test("a malformed detail response (more than one row) throws", async () => {
    mockRpcResponses({ detail: { data: [FULL_DETAIL_ROW, FULL_DETAIL_ROW] }, documents: { data: [] } });

    await expect(getOfficeApplicantDetail(APPLICANT_ID)).rejects.toThrow();
  });

  test("a documents RPC error (after a successful detail lookup) throws — never silently becomes an empty documents list", async () => {
    mockRpcResponses({
      detail: { data: [FULL_DETAIL_ROW] },
      documents: { error: { code: "XXYYY", message: "boom" } },
    });

    await expect(getOfficeApplicantDetail(APPLICANT_ID)).rejects.toThrow();
  });

  test("documents are mapped to camelCase and sorted by the canonical document-type order", async () => {
    mockRpcResponses({
      detail: { data: [FULL_DETAIL_ROW] },
      documents: {
        data: [
          {
            requirement_id: "22222222-2222-2222-2222-222222222222",
            document_type: "infection_protection_instruction",
            is_required: true,
            document_id: null,
            status: null,
            original_filename: null,
            uploaded_at: null,
            rejection_reason: null,
          },
          {
            requirement_id: "33333333-3333-3333-3333-333333333333",
            document_type: "identity_document",
            is_required: true,
            document_id: "44444444-4444-4444-4444-444444444444",
            status: "uploaded",
            original_filename: "ausweis.png",
            uploaded_at: "2026-08-01T00:00:00Z",
            rejection_reason: null,
          },
        ],
      },
    });

    const result = await getOfficeApplicantDetail(APPLICANT_ID);

    expect(result.status).toBe("found");
    if (result.status !== "found") throw new Error("expected found");
    // identity_document sorts before infection_protection_instruction in
    // DOCUMENT_REQUIREMENT_DEFINITIONS' canonical order, even though the
    // mocked RPC returned it second.
    expect(result.detail.documents.map((d) => d.documentType)).toEqual([
      "identity_document",
      "infection_protection_instruction",
    ]);
    expect(result.detail.documents[0]).toEqual({
      requirementId: "33333333-3333-3333-3333-333333333333",
      documentType: "identity_document",
      isRequired: true,
      documentId: "44444444-4444-4444-4444-444444444444",
      status: "uploaded",
      originalFilename: "ausweis.png",
      uploadedAt: "2026-08-01T00:00:00Z",
      rejectionReason: null,
    });
  });

  test("an empty documents list maps to an empty array, not null/undefined", async () => {
    mockRpcResponses({ detail: { data: [FULL_DETAIL_ROW] }, documents: { data: [] } });

    const result = await getOfficeApplicantDetail(APPLICANT_ID);

    expect(result.status).toBe("found");
    if (result.status !== "found") throw new Error("expected found");
    expect(result.detail.documents).toEqual([]);
  });
});
