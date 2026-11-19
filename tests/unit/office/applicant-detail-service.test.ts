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
vi.mock("@/lib/office/archive-service", () => ({ getArchiveState: async () => null }));
vi.mock("@/lib/office/operational-outcome-service", () => ({
  loadOperationalStates: async () => new Map(),
  operationalStateOrDefault: () => ({
    outcome: "active",
    decidedAt: null,
    canMarkNichtAngetreten: false,
    canMarkManuellErledigt: false,
  }),
}));
vi.mock("@/lib/office/not-attended-service", () => ({
  loadNotAttendedStates: async (statuses: Map<string, string>) =>
    new Map([...statuses.keys()].map((id) => [id, { notAttended: false, canMarkNotAttended: false }])),
}));
vi.mock("@/lib/office/document-not-required-service", () => ({
  listNotRequiredRequirementIds: async () => new Set<string>(),
}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({ rpc: rpcMock }),
}));

const APPLICANT_ID = "11111111-1111-1111-1111-111111111111";

const FULL_DETAIL_ROW = {
  applicant_id: APPLICANT_ID,
  status: "in_progress",
  current_step: 3,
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
  salutation: "Frau",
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
  secondary_employment_confirmed_at: "2026-11-05T09:00:00+00:00",
  secondary_employment_type: null,
  secondary_employment_other: null,
  apprenticeship_company_name: null,
  current_employer_name: "Muster GmbH",
  current_employment_type: "part_time",
  had_temp_agency_employment_18m: true,
  prior_agency_employer_name: "Zeitarbeit Nord GmbH",
  prior_agency_from: "2025-01-01",
  prior_agency_to: "2025-06-30",
  prior_agency_client_name: "Lager Süd AG",
  had_short_term_employment_this_year: true,
  short_term_employment_days: 25,
  short_term_employment_year: 2026,

  account_holder: "Anna Muster",
  iban: "DE89370400440532013000",
  tax_id: "12345678901",
  tax_id_provided_to_other_employer: false,
  social_security_number: "65170839J003",

  insurance_type: "gesetzlich",
  insurance_status: "self",
  provider_name: "AOK",
  is_eu_citizen: true,
  residence_permit_valid_until: null,
  work_permit_valid_until: null,

  information_correct: false,
  privacy_notice_acknowledged: false,
  document_authenticity_confirmed: false,
  privacy_notice_version: null,
  declarations_confirmed_at: null,
};

function mockRpcResponses(options: {
  detail?: { data?: unknown; error?: unknown };
  documents?: { data?: unknown; error?: unknown };
  bank?: { data?: unknown; error?: unknown };
}) {
  rpcMock.mockImplementation((name: string) => {
    // T3: only the _v2 detail RPC is mocked — a call to the old
    // office_get_applicant_detail would hit the throw below.
    if (name === "office_get_applicant_detail_v2") {
      return Promise.resolve({ data: options.detail?.data ?? null, error: options.detail?.error ?? null });
    }
    if (name === "office_get_applicant_documents") {
      return Promise.resolve({ data: options.documents?.data ?? [], error: options.documents?.error ?? null });
    }
    if (name === "office_get_applicant_bank") {
      return Promise.resolve({ data: options.bank?.data ?? [], error: options.bank?.error ?? null });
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

    const result = await getOfficeApplicantDetail(APPLICANT_ID, "Mannheim");

    expect(result.status).toBe("found");
    if (result.status !== "found") throw new Error("expected found");
    expect(result.detail.applicantId).toBe(APPLICANT_ID);
    expect(result.detail.firstName).toBe("Anna");
    expect(result.detail.lastName).toBe("Muster");
    expect(result.detail.salutation).toBe("Frau");
    expect(result.detail.contactPhone).toBe("+49 151 23456789");
    expect(result.detail.currentStatus).toBe("employed");
    expect(result.detail.accountHolder).toBe("Anna Muster");
    expect(result.detail.weeklyHours).toBe("40");
    expect(result.detail.insuranceType).toBe("gesetzlich");
  });

  test("calls office_get_applicant_detail_v2 (never the old v1 RPC) with the applicant id and office branch", async () => {
    mockRpcResponses({ detail: { data: [FULL_DETAIL_ROW] }, documents: { data: [] } });

    await getOfficeApplicantDetail(APPLICANT_ID, "Mannheim");

    expect(rpcMock).toHaveBeenCalledWith("office_get_applicant_detail_v2", {
      p_applicant_id: APPLICANT_ID,
      p_office_branch: "Mannheim",
    });
    expect(rpcMock).toHaveBeenCalledWith("office_get_applicant_documents", {
      p_applicant_id: APPLICANT_ID,
      p_office_branch: "Mannheim",
    });
    expect(rpcMock.mock.calls.map(([name]) => name)).not.toContain("office_get_applicant_detail");
    // detail, documents and (BANK-02) the bank identification
    expect(rpcMock).toHaveBeenCalledTimes(3);
  });

  test("maps all ten T1/T2 employment fields", async () => {
    mockRpcResponses({ detail: { data: [FULL_DETAIL_ROW] }, documents: { data: [] } });

    const result = await getOfficeApplicantDetail(APPLICANT_ID, "Mannheim");

    expect(result.status).toBe("found");
    if (result.status !== "found") throw new Error("expected found");
    expect(result.detail).toMatchObject({
      currentEmployerName: "Muster GmbH",
      currentEmploymentType: "part_time",
      hadTempAgencyEmployment18m: true,
      priorAgencyEmployerName: "Zeitarbeit Nord GmbH",
      priorAgencyFrom: "2025-01-01",
      priorAgencyTo: "2025-06-30",
      priorAgencyClientName: "Lager Süd AG",
      hadShortTermEmploymentThisYear: true,
      shortTermEmploymentDays: 25,
      shortTermEmploymentYear: 2026,
    });
  });

  test("a historical applicant (all ten employment columns NULL) maps them to null, not false/0/empty", async () => {
    const row = {
      ...FULL_DETAIL_ROW,
      current_employer_name: null,
      current_employment_type: null,
      had_temp_agency_employment_18m: null,
      prior_agency_employer_name: null,
      prior_agency_from: null,
      prior_agency_to: null,
      prior_agency_client_name: null,
      had_short_term_employment_this_year: null,
      short_term_employment_days: null,
      short_term_employment_year: null,
    };
    mockRpcResponses({ detail: { data: [row] }, documents: { data: [] } });

    const result = await getOfficeApplicantDetail(APPLICANT_ID, "Mannheim");

    expect(result.status).toBe("found");
    if (result.status !== "found") throw new Error("expected found");
    expect(result.detail.currentEmployerName).toBeNull();
    expect(result.detail.currentEmploymentType).toBeNull();
    expect(result.detail.hadTempAgencyEmployment18m).toBeNull();
    expect(result.detail.priorAgencyEmployerName).toBeNull();
    expect(result.detail.priorAgencyFrom).toBeNull();
    expect(result.detail.priorAgencyTo).toBeNull();
    expect(result.detail.priorAgencyClientName).toBeNull();
    expect(result.detail.hadShortTermEmploymentThisYear).toBeNull();
    expect(result.detail.shortTermEmploymentDays).toBeNull();
    expect(result.detail.shortTermEmploymentYear).toBeNull();
    // Existing data is untouched.
    expect(result.detail.firstName).toBe("Anna");
    expect(result.detail.currentStatus).toBe("employed");
  });

  test("the legacy compatibility fields stay on the DTO (still consumed by the XLSX export)", async () => {
    mockRpcResponses({ detail: { data: [FULL_DETAIL_ROW] }, documents: { data: [] } });

    const result = await getOfficeApplicantDetail(APPLICANT_ID, "Mannheim");

    expect(result.status).toBe("found");
    if (result.status !== "found") throw new Error("expected found");
    expect(result.detail.preferredEmploymentType).toBe("full_time");
    expect(result.detail.weeklyHours).toBe("40");
    expect(result.detail.employmentPriority).toBe("primary");
  });

  test("a historical row without salutation maps to null", async () => {
    mockRpcResponses({ detail: { data: [{ ...FULL_DETAIL_ROW, salutation: null }] }, documents: { data: [] } });

    const result = await getOfficeApplicantDetail(APPLICANT_ID, "Mannheim");

    expect(result.status).toBe("found");
    if (result.status !== "found") throw new Error("expected found");
    expect(result.detail.salutation).toBeNull();
    expect(result.detail.firstName).toBe("Anna");
  });

  test("null values throughout the row are mapped as null, not coerced or dropped", async () => {
    const row = { ...FULL_DETAIL_ROW, first_name: null, last_name: null, contact_phone: null, street: null };
    mockRpcResponses({ detail: { data: [row] }, documents: { data: [] } });

    const result = await getOfficeApplicantDetail(APPLICANT_ID, "Mannheim");

    expect(result.status).toBe("found");
    if (result.status !== "found") throw new Error("expected found");
    expect(result.detail.firstName).toBeNull();
    expect(result.detail.lastName).toBeNull();
    expect(result.detail.contactPhone).toBeNull();
    expect(result.detail.street).toBeNull();
  });

  test("IBAN is passed through in full (Office must see which number to correct)", async () => {
    mockRpcResponses({ detail: { data: [FULL_DETAIL_ROW] }, documents: { data: [] } });

    const result = await getOfficeApplicantDetail(APPLICANT_ID, "Mannheim");

    expect(result.status).toBe("found");
    if (result.status !== "found") throw new Error("expected found");
    expect(result.detail.iban).toBe("DE89370400440532013000");
  });

  test("Steuer-ID is passed through in full", async () => {
    mockRpcResponses({ detail: { data: [FULL_DETAIL_ROW] }, documents: { data: [] } });

    const result = await getOfficeApplicantDetail(APPLICANT_ID, "Mannheim");

    expect(result.status).toBe("found");
    if (result.status !== "found") throw new Error("expected found");
    expect(result.detail.taxId).toBe("12345678901");
    expect(result.detail.taxIdProvidedToOtherEmployer).toBe(false);
    expect(result.detail.secondaryEmploymentConfirmedAt).toBe("2026-11-05T09:00:00+00:00");
  });

  test("a null IBAN/Steuer-ID stays null, not an error", async () => {
    const row = { ...FULL_DETAIL_ROW, iban: null, tax_id: null };
    mockRpcResponses({ detail: { data: [row] }, documents: { data: [] } });

    const result = await getOfficeApplicantDetail(APPLICANT_ID, "Mannheim");

    expect(result.status).toBe("found");
    if (result.status !== "found") throw new Error("expected found");
    expect(result.detail.iban).toBeNull();
    expect(result.detail.taxId).toBeNull();
  });

  test("Sozialversicherungsnummer is passed through unmasked (Ticket P1-A2 business decision)", async () => {
    mockRpcResponses({ detail: { data: [FULL_DETAIL_ROW] }, documents: { data: [] } });

    const result = await getOfficeApplicantDetail(APPLICANT_ID, "Mannheim");

    expect(result.status).toBe("found");
    if (result.status !== "found") throw new Error("expected found");
    expect(result.detail.socialSecurityNumber).toBe("65170839J003");
  });

  test("a NULL Sozialversicherungsnummer (existing applicant) maps to null", async () => {
    const row = { ...FULL_DETAIL_ROW, social_security_number: null };
    mockRpcResponses({ detail: { data: [row] }, documents: { data: [] } });

    const result = await getOfficeApplicantDetail(APPLICANT_ID, "Mannheim");

    expect(result.status).toBe("found");
    if (result.status !== "found") throw new Error("expected found");
    expect(result.detail.socialSecurityNumber).toBeNull();
  });

  test("the DTO exposes no snake_case database keys and no token/security field", async () => {
    mockRpcResponses({ detail: { data: [FULL_DETAIL_ROW] }, documents: { data: [] } });

    const result = await getOfficeApplicantDetail(APPLICANT_ID, "Mannheim");

    expect(result.status).toBe("found");
    if (result.status !== "found") throw new Error("expected found");
    const keys = Object.keys(result.detail);
    expect(keys).not.toContain("tax_id");
    expect(keys).not.toContain("social_security_number");
    expect(keys).not.toContain("resumeTokenHash");
    expect(keys).not.toContain("resumeTokenId");
    expect(keys).not.toContain("storagePath");
  });

  test("a P0002 (not found) error resolves to { status: 'not_found' } — it never throws", async () => {
    mockRpcResponses({ detail: { error: { code: "P0002", message: "applicant not found for ..." } } });

    const result = await getOfficeApplicantDetail(APPLICANT_ID, "Mannheim");

    expect(result).toEqual({ status: "not_found" });
  });

  test("a non-P0002 RPC error throws a generic Error without leaking the raw detail", async () => {
    mockRpcResponses({
      detail: { error: { code: "XXYYY", message: "internal database detail that must not leak" } },
    });

    let thrown: unknown;
    try {
      await getOfficeApplicantDetail(APPLICANT_ID, "Mannheim");
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).not.toContain("internal database detail");
  });

  test("a malformed detail response (zero rows) throws rather than becoming an empty result", async () => {
    mockRpcResponses({ detail: { data: [] }, documents: { data: [] } });

    await expect(getOfficeApplicantDetail(APPLICANT_ID, "Mannheim")).rejects.toThrow();
  });

  test("a malformed detail response (more than one row) throws", async () => {
    mockRpcResponses({ detail: { data: [FULL_DETAIL_ROW, FULL_DETAIL_ROW] }, documents: { data: [] } });

    await expect(getOfficeApplicantDetail(APPLICANT_ID, "Mannheim")).rejects.toThrow();
  });

  test("a documents RPC error (after a successful detail lookup) throws — never silently becomes an empty documents list", async () => {
    mockRpcResponses({
      detail: { data: [FULL_DETAIL_ROW] },
      documents: { error: { code: "XXYYY", message: "boom" } },
    });

    await expect(getOfficeApplicantDetail(APPLICANT_ID, "Mannheim")).rejects.toThrow();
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
            document_type: "university_enrollment_certificate",
            is_required: false,
            document_id: "44444444-4444-4444-4444-444444444444",
            status: "uploaded",
            original_filename: "immatrikulation.png",
            uploaded_at: "2026-08-01T00:00:00Z",
            rejection_reason: null,
          },
        ],
      },
    });

    const result = await getOfficeApplicantDetail(APPLICANT_ID, "Mannheim");

    expect(result.status).toBe("found");
    if (result.status !== "found") throw new Error("expected found");
    // university_enrollment_certificate sorts before
    // infection_protection_instruction in DOCUMENT_REQUIREMENT_DEFINITIONS'
    // canonical order, even though the mocked RPC returned it second.
    expect(result.detail.documents.map((d) => d.documentType)).toEqual([
      "university_enrollment_certificate",
      "infection_protection_instruction",
    ]);
    expect(result.detail.documents[0]).toEqual({
      notRequired: false,
      requirementId: "33333333-3333-3333-3333-333333333333",
      documentType: "university_enrollment_certificate",
      isRequired: false,
      documentId: "44444444-4444-4444-4444-444444444444",
      status: "uploaded",
      originalFilename: "immatrikulation.png",
      uploadedAt: "2026-08-01T00:00:00Z",
      rejectionReason: null,
      side: null,
    });
  });

  test("an empty documents list maps to an empty array, not null/undefined", async () => {
    mockRpcResponses({ detail: { data: [FULL_DETAIL_ROW] }, documents: { data: [] } });

    const result = await getOfficeApplicantDetail(APPLICANT_ID, "Mannheim");

    expect(result.status).toBe("found");
    if (result.status !== "found") throw new Error("expected found");
    expect(result.detail.documents).toEqual([]);
  });
});

// Mannheim pilot ticket: Office document visibility cleanup. FULL_DETAIL_ROW
// is current_status="employed", is_eu_citizen=true — so only
// infection_protection_instruction is currently applicable, while
// residence_permit/work_permit (non-EU only) and school_certificate/
// university_enrollment_certificate (student statuses only) are not. This
// never touches office_get_applicant_documents or seed_applicant_document_
// requirements — it's a pure filter over the DTO this function already
// assembles.
function documentRow(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    requirement_id: "10000000-0000-0000-0000-000000000000",
    document_type: "infection_protection_instruction",
    is_required: true,
    document_id: null,
    status: null,
    original_filename: null,
    uploaded_at: null,
    rejection_reason: null,
    ...overrides,
  };
}

describe("getOfficeApplicantDetail — document visibility filter", () => {
  beforeEach(() => {
    rpcMock.mockReset();
  });

  test("a required, currently-applicable document stays visible even when missing", async () => {
    mockRpcResponses({
      detail: { data: [FULL_DETAIL_ROW] },
      documents: { data: [documentRow({ document_type: "infection_protection_instruction", is_required: true, document_id: null })] },
    });

    const result = await getOfficeApplicantDetail(APPLICANT_ID, "Mannheim");

    expect(result.status).toBe("found");
    if (result.status !== "found") throw new Error("expected found");
    expect(result.detail.documents.map((d) => d.documentType)).toContain("infection_protection_instruction");
  });

  test("a required, currently-applicable, uploaded document stays visible", async () => {
    mockRpcResponses({
      detail: { data: [FULL_DETAIL_ROW] },
      documents: {
        data: [
          documentRow({
            document_type: "infection_protection_instruction",
            is_required: true,
            document_id: "aaaaaaaa-0000-0000-0000-000000000000",
            status: "uploaded",
          }),
        ],
      },
    });

    const result = await getOfficeApplicantDetail(APPLICANT_ID, "Mannheim");

    expect(result.status).toBe("found");
    if (result.status !== "found") throw new Error("expected found");
    expect(result.detail.documents.map((d) => d.documentType)).toContain("infection_protection_instruction");
  });

  test("an irrelevant document type (not applicable, never uploaded) is hidden", async () => {
    // school_certificate: FULL_DETAIL_ROW's current_status is "employed",
    // not "school_student" — a stale row (e.g. left over from a prior
    // status), never uploaded.
    mockRpcResponses({
      detail: { data: [FULL_DETAIL_ROW] },
      documents: {
        data: [
          documentRow({
            requirement_id: "20000000-0000-0000-0000-000000000000",
            document_type: "school_certificate",
            is_required: false,
            document_id: null,
          }),
        ],
      },
    });

    const result = await getOfficeApplicantDetail(APPLICANT_ID, "Mannheim");

    expect(result.status).toBe("found");
    if (result.status !== "found") throw new Error("expected found");
    expect(result.detail.documents).toEqual([]);
  });

  test("a normally-optional document that was uploaded anyway stays visible, even if no longer applicable", async () => {
    mockRpcResponses({
      detail: { data: [FULL_DETAIL_ROW] },
      documents: {
        data: [
          documentRow({
            requirement_id: "30000000-0000-0000-0000-000000000000",
            document_type: "school_certificate",
            is_required: false,
            document_id: "bbbbbbbb-0000-0000-0000-000000000000",
            status: "uploaded",
            original_filename: "zeugnis.pdf",
          }),
        ],
      },
    });

    const result = await getOfficeApplicantDetail(APPLICANT_ID, "Mannheim");

    expect(result.status).toBe("found");
    if (result.status !== "found") throw new Error("expected found");
    expect(result.detail.documents.map((d) => d.documentType)).toContain("school_certificate");
  });

  test("a currently-applicable optional document with nothing uploaded yet stays visible (not hidden just for being optional)", async () => {
    const nonEuRow = { ...FULL_DETAIL_ROW, is_eu_citizen: false };
    mockRpcResponses({
      detail: { data: [nonEuRow] },
      documents: {
        data: [
          documentRow({
            requirement_id: "40000000-0000-0000-0000-000000000000",
            document_type: "residence_permit",
            is_required: false,
            document_id: null,
          }),
        ],
      },
    });

    const result = await getOfficeApplicantDetail(APPLICANT_ID, "Mannheim");

    expect(result.status).toBe("found");
    if (result.status !== "found") throw new Error("expected found");
    // Applicable (non-EU) but never uploaded, is_required=false — still
    // shown, matching "do not hide a document merely because it is
    // currently missing if it is [currently applicable to the applicant]".
    expect(result.detail.documents.map((d) => d.documentType)).toContain("residence_permit");
  });

  test("that same optional document is hidden once EU status no longer applies and nothing was uploaded", async () => {
    mockRpcResponses({
      detail: { data: [FULL_DETAIL_ROW] }, // is_eu_citizen: true here
      documents: {
        data: [
          documentRow({
            requirement_id: "50000000-0000-0000-0000-000000000000",
            document_type: "residence_permit",
            is_required: false,
            document_id: null,
          }),
        ],
      },
    });

    const result = await getOfficeApplicantDetail(APPLICANT_ID, "Mannheim");

    expect(result.status).toBe("found");
    if (result.status !== "found") throw new Error("expected found");
    expect(result.detail.documents).toEqual([]);
  });

  test("a mixed set: only the applicable-or-uploaded rows survive, in canonical order", async () => {
    mockRpcResponses({
      detail: { data: [FULL_DETAIL_ROW] }, // employed, EU citizen
      documents: {
        data: [
          documentRow({
            requirement_id: "60000000-0000-0000-0000-000000000000",
            document_type: "infection_protection_instruction",
            is_required: true,
            document_id: null,
          }),
          documentRow({
            requirement_id: "70000000-0000-0000-0000-000000000000",
            document_type: "identity_document",
            is_required: true,
            document_id: "cccccccc-0000-0000-0000-000000000000",
            status: "uploaded",
          }),
          // Stale, never applicable now, never uploaded — must be hidden.
          documentRow({
            requirement_id: "80000000-0000-0000-0000-000000000000",
            document_type: "university_enrollment_certificate",
            is_required: false,
            document_id: null,
          }),
          // Stale but was uploaded — must stay visible.
          documentRow({
            requirement_id: "90000000-0000-0000-0000-000000000000",
            document_type: "work_permit",
            is_required: false,
            document_id: "dddddddd-0000-0000-0000-000000000000",
            status: "verified",
          }),
        ],
      },
    });

    const result = await getOfficeApplicantDetail(APPLICANT_ID, "Mannheim");

    expect(result.status).toBe("found");
    if (result.status !== "found") throw new Error("expected found");
    // The historical identity_document (retired, Ticket P1) is hidden
    // even though it has an uploaded document.
    expect(result.detail.documents.map((d) => d.documentType)).toEqual([
      "work_permit",
      "infection_protection_instruction",
    ]);
  });

  test("Ticket P1: a historical identity_document is never shown, even with a verified uploaded document", async () => {
    mockRpcResponses({
      detail: { data: [FULL_DETAIL_ROW] }, // EU citizen — identity_document was required before P1
      documents: {
        data: [
          documentRow({
            requirement_id: "a0000000-0000-0000-0000-000000000000",
            document_type: "identity_document",
            is_required: true, // historical DB value, never rewritten
            document_id: "eeeeeeee-0000-0000-0000-000000000000",
            status: "verified",
          }),
        ],
      },
    });

    const result = await getOfficeApplicantDetail(APPLICANT_ID, "Mannheim");

    expect(result.status).toBe("found");
    if (result.status !== "found") throw new Error("expected found");
    expect(result.detail.documents).toEqual([]);
  });

  test("Ticket P1: a historical identity_document requirement with no document is hidden (never shown as missing)", async () => {
    mockRpcResponses({
      detail: { data: [FULL_DETAIL_ROW] },
      documents: {
        data: [documentRow({ document_type: "identity_document", is_required: true, document_id: null })],
      },
    });

    const result = await getOfficeApplicantDetail(APPLICANT_ID, "Mannheim");

    expect(result.status).toBe("found");
    if (result.status !== "found") throw new Error("expected found");
    expect(result.detail.documents).toEqual([]);
  });
});


describe("getOfficeApplicantDetail - BANK-02 bank identification", () => {
  const STORED_BANK_ROW = {
    bank_code: "37040044",
    bank_name: "Commerzbank",
    bic: "COBADEFFXXX",
    bank_lookup_status: "identified",
    bank_directory_version: "2026-09-07",
    bank_identified_at: "2026-10-14T09:00:00Z",
  };

  test("reads the stored identification from office_get_applicant_bank with the same branch check", async () => {
    mockRpcResponses({ detail: { data: [FULL_DETAIL_ROW] }, bank: { data: [STORED_BANK_ROW] } });

    const result = await getOfficeApplicantDetail(APPLICANT_ID, "Mannheim");

    expect(rpcMock).toHaveBeenCalledWith("office_get_applicant_bank", {
      p_applicant_id: APPLICANT_ID,
      p_office_branch: "Mannheim",
    });
    expect(result.status).toBe("found");
    if (result.status !== "found") return;
    expect(result.detail.bankIdentification).toEqual({
      status: "identified",
      bankCode: "37040044",
      bankName: "Commerzbank",
      bic: "COBADEFFXXX",
      directoryVersion: "2026-09-07",
      identifiedAt: "2026-10-14T09:00:00Z",
    });
  });

  test("an applicant saved before BANK-02 has no stored identification (all null)", async () => {
    mockRpcResponses({
      detail: { data: [FULL_DETAIL_ROW] },
      bank: {
        data: [{ bank_code: null, bank_name: null, bic: null, bank_lookup_status: null, bank_directory_version: null, bank_identified_at: null }],
      },
    });

    const result = await getOfficeApplicantDetail(APPLICANT_ID, "Mannheim");

    expect(result.status === "found" && result.detail.bankIdentification.status).toBeNull();
  });

  test("the bank identification can never break the detail page: an RPC error degrades to 'not identified' and logs only the code", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    mockRpcResponses({ detail: { data: [FULL_DETAIL_ROW] }, bank: { error: { code: "PGRST202", message: "iban DE89370400440532013000 secret" } } });

    const result = await getOfficeApplicantDetail(APPLICANT_ID, "Mannheim");

    expect(result.status).toBe("found");
    expect(result.status === "found" && result.detail.bankIdentification.status).toBeNull();
    expect(consoleError).toHaveBeenCalledWith("Failed to load office applicant bank identification", { code: "PGRST202" });
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain("DE89370400440532013000");
  });
});
