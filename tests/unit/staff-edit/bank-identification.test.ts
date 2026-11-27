import { beforeEach, describe, expect, test, vi } from "vitest";
import { saveStaffSection } from "@/lib/staff-edit/service";

// BANK-02: a staff correction of the IBAN (Office before the Zvoove export, Lohn
// after it - decided by staff_update_applicant_profile) carries the bank
// identification the server derived from the new IBAN INTO THE SAME RPC, i.e. the
// same authorized, audited database transaction. Every RPC is mocked.
const { rpcMock } = vi.hoisted(() => ({ rpcMock: vi.fn() }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({ rpc: rpcMock }),
}));

const APPLICANT_ID = "11111111-1111-1111-1111-111111111111";
const USER_ID = "22222222-2222-2222-2222-222222222222";
const OFFICE = { userId: USER_ID, role: "office" as const, branch: "Mannheim" as const };
const LOHN = { userId: USER_ID, role: "lohn" as const };
const VERSION = "2026-10-07T12:00:00.123456+00:00";

const STORED = { account_holder: "Erika Mustermann", iban: "DE89370400440532013000" };
const COMMERZBANK = { accountHolder: "Erika Mustermann", iban: "DE89370400440532013000" };
const DKB = { accountHolder: "Erika Mustermann", iban: "DE02120300000000202051" };
const FOREIGN = { accountHolder: "Erika Mustermann", iban: "GB29 NWBK 6016 1331 9268 19" };
const UNKNOWN_BLZ = { accountHolder: "Erika Mustermann", iban: "DE37999999990123456789" };

function mockRpcs(update: { outcome: string; changed_fields: string[]; block_reason?: string | null } | { error: { code: string; hint?: string } }) {
  rpcMock.mockImplementation(async (name: string) => {
    if (name === "staff_get_applicant_section") {
      return { data: [{ can_edit: true, block_reason: null, version: VERSION, values: STORED }], error: null };
    }
    if (name === "staff_update_applicant_profile") {
      return "error" in update ? { data: null, error: update.error } : { data: [{ block_reason: null, ...update }], error: null };
    }
    throw new Error(`unexpected rpc ${name}`);
  });
}

const updateCall = () => rpcMock.mock.calls.find(([name]) => name === "staff_update_applicant_profile");

beforeEach(() => {
  rpcMock.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("saving the bank section sends the server-derived identification in the SAME RPC", () => {
  test.each([
    ["Office", OFFICE, "office"],
    ["Lohn", LOHN, "lohn"],
  ])("%s: the identified bank travels with the corrected IBAN", async (_label, actor, role) => {
    mockRpcs({ outcome: "saved", changed_fields: ["iban"] });

    const result = await saveStaffSection(actor, APPLICANT_ID, "bank", DKB, VERSION);

    expect(result).toMatchObject({ success: true, outcome: "saved" });
    expect(updateCall()?.[1]).toEqual({
      p_actor_user_id: USER_ID,
      p_actor_role: role,
      ...(role === "office" ? { p_office_branch: "Mannheim" } : {}),
      p_applicant_id: APPLICANT_ID,
      p_section: "bank",
      p_values: { account_holder: "Erika Mustermann", iban: "DE02120300000000202051" },
      p_expected_version: VERSION,
      p_bank_code: "12030000",
      p_bank_name: "Deutsche Kreditbank Berlin",
      p_bic: "BYLADEM1001",
      p_bank_lookup_status: "identified",
      p_bank_directory_version: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
    });
  });

  test("there is no second database write after the correction: the only RPCs are the section read and the correction", async () => {
    mockRpcs({ outcome: "saved", changed_fields: ["iban"] });

    await saveStaffSection(OFFICE, APPLICANT_ID, "bank", DKB, VERSION);

    expect(rpcMock.mock.calls.map(([name]) => name)).toEqual(["staff_get_applicant_section", "staff_update_applicant_profile"]);
  });

  test("a foreign IBAN travels as not_applicable, an unknown Bankleitzahl as not_found - never blocking the correction", async () => {
    mockRpcs({ outcome: "saved", changed_fields: ["iban"] });

    await saveStaffSection(LOHN, APPLICANT_ID, "bank", FOREIGN, VERSION);
    expect(updateCall()?.[1]).toMatchObject({ p_bank_code: null, p_bank_name: null, p_bic: null, p_bank_lookup_status: "not_applicable" });

    rpcMock.mockClear();
    mockRpcs({ outcome: "saved", changed_fields: ["iban"] });
    const result = await saveStaffSection(OFFICE, APPLICANT_ID, "bank", UNKNOWN_BLZ, VERSION);
    expect(result).toMatchObject({ success: true });
    expect(updateCall()?.[1]).toMatchObject({ p_bank_code: "99999999", p_bank_name: null, p_bank_lookup_status: "not_found" });
  });

  test("the identification is always derived from the submitted IBAN, never taken from the form: extra keys are refused before any RPC", async () => {
    mockRpcs({ outcome: "saved", changed_fields: ["iban"] });

    const result = await saveStaffSection(OFFICE, APPLICANT_ID, "bank", { ...DKB, bankName: "Fake Bank", bic: "FAKEDEFFXXX" }, VERSION);

    expect(result).toMatchObject({ success: false, kind: "validation" });
    expect(updateCall()).toBeUndefined();
  });

  test("other sections send no identification parameters at all", async () => {
    rpcMock.mockImplementation(async (name: string) => {
      if (name === "staff_get_applicant_section") {
        return { data: [{ can_edit: true, block_reason: null, version: VERSION, values: { tax_id: null } }], error: null };
      }
      return { data: [{ outcome: "saved", block_reason: null, changed_fields: ["tax_id"] }], error: null };
    });

    await saveStaffSection(OFFICE, APPLICANT_ID, "tax", { taxId: "01234567896", taxIdProvidedToOtherEmployer: "no" }, VERSION);

    expect(Object.keys(updateCall()?.[1] as object).some((key) => key.startsWith("p_bank"))).toBe(false);
  });

  test.each([
    ["conflict", { outcome: "conflict", changed_fields: [] }],
    ["blocked (Office after the export, Lohn before it)", { outcome: "blocked", changed_fields: [], block_reason: "exported_locked" }],
    ["no change", { outcome: "no_change", changed_fields: [] }],
  ])("a %s result is reported as before and nothing else is written", async (_label, update) => {
    mockRpcs(update);

    await saveStaffSection(OFFICE, APPLICANT_ID, "bank", DKB, VERSION);

    expect(rpcMock.mock.calls.map(([name]) => name)).toEqual(["staff_get_applicant_section", "staff_update_applicant_profile"]);
  });

  test("a database refusal (for example an invalid IBAN) is reported as a validation error and leaves nothing half-done", async () => {
    mockRpcs({ error: { code: "P0004", hint: "iban:invalid" } });

    const result = await saveStaffSection(OFFICE, APPLICANT_ID, "bank", DKB, VERSION);

    expect(result).toMatchObject({ success: false, kind: "validation" });
    expect(rpcMock.mock.calls.map(([name]) => name)).toEqual(["staff_get_applicant_section", "staff_update_applicant_profile"]);
  });

  test("a connection failure during the correction is a generic error, logged by code only", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    mockRpcs({ error: { code: "08006" } });

    const result = await saveStaffSection(OFFICE, APPLICANT_ID, "bank", DKB, VERSION);

    expect(result).toMatchObject({ success: false, kind: "error" });
    expect(JSON.stringify(consoleError.mock.calls)).not.toMatch(/DE02|DE89|Mustermann|Deutsche Kreditbank/);
  });

  test("the Lohn Zvoove reminder behavior is unchanged", async () => {
    mockRpcs({ outcome: "saved", changed_fields: ["iban"] });

    expect(await saveStaffSection(LOHN, APPLICANT_ID, "bank", DKB, VERSION)).toMatchObject({ success: true, zvooveReminder: true });
    expect(await saveStaffSection(OFFICE, APPLICANT_ID, "bank", COMMERZBANK, VERSION)).toMatchObject({ success: true, zvooveReminder: false });
  });
});
