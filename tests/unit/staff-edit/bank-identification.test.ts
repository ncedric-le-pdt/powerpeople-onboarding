import { beforeEach, describe, expect, test, vi } from "vitest";
import { saveStaffSection } from "@/lib/staff-edit/service";

// BANK-02: an authorized correction of the IBAN (Office before the export,
// Lohn after it - decided by staff_update_applicant_profile, untouched)
// re-identifies the bank. Every RPC is mocked.
const { rpcMock } = vi.hoisted(() => ({ rpcMock: vi.fn() }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({ rpc: rpcMock }),
}));

const APPLICANT_ID = "11111111-1111-1111-1111-111111111111";
const USER_ID = "22222222-2222-2222-2222-222222222222";
const OFFICE = { userId: USER_ID, role: "office" as const };
const LOHN = { userId: USER_ID, role: "lohn" as const };
const VERSION = "2026-10-07T12:00:00.123456+00:00";

const STORED = { account_holder: "Erika Mustermann", iban: "DE89370400440532013000" };
const COMMERZBANK = { accountHolder: "Erika Mustermann", iban: "DE89370400440532013000" };
const DKB = { accountHolder: "Erika Mustermann", iban: "DE02120300000000202051" };
const FOREIGN = { accountHolder: "Erika Mustermann", iban: "GB29 NWBK 6016 1331 9268 19" };

function mockRpcs(update: { outcome: string; changed_fields: string[]; block_reason?: string | null }, identification: { data?: unknown; error?: { code: string; message?: string } | null } = { data: "identified" }) {
  rpcMock.mockImplementation(async (name: string) => {
    if (name === "staff_get_applicant_section") {
      return { data: [{ can_edit: true, block_reason: null, version: VERSION, values: STORED }], error: null };
    }
    if (name === "staff_update_applicant_profile") {
      return { data: [{ block_reason: null, ...update }], error: null };
    }
    if (name === "set_bank_identification") {
      return { data: identification.data ?? null, error: identification.error ?? null };
    }
    throw new Error(`unexpected rpc ${name}`);
  });
}

const identificationCalls = () => rpcMock.mock.calls.filter(([name]) => name === "set_bank_identification");

beforeEach(() => {
  rpcMock.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("saving the bank section re-identifies the bank", () => {
  test.each([
    ["Office", OFFICE],
    ["Lohn", LOHN],
  ])("%s: a saved IBAN change stores the identification derived on the server", async (_label, actor) => {
    mockRpcs({ outcome: "saved", changed_fields: ["iban"] });

    const result = await saveStaffSection(actor, APPLICANT_ID, "bank", DKB, VERSION);

    expect(result).toMatchObject({ success: true, outcome: "saved" });
    expect(identificationCalls()).toHaveLength(1);
    expect(identificationCalls()[0][1]).toEqual({
      p_applicant_id: APPLICANT_ID,
      p_bank_code: "12030000",
      p_bank_name: "Deutsche Kreditbank Berlin",
      p_bic: "BYLADEM1001",
      p_bank_lookup_status: "identified",
      p_bank_directory_version: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
    });
  });

  test("the identification is requested only AFTER the authorized correction succeeded", async () => {
    mockRpcs({ outcome: "saved", changed_fields: ["iban"] });

    await saveStaffSection(OFFICE, APPLICANT_ID, "bank", DKB, VERSION);

    const order = rpcMock.mock.calls.map(([name]) => name);
    expect(order.indexOf("set_bank_identification")).toBeGreaterThan(order.indexOf("staff_update_applicant_profile"));
  });

  test("a foreign IBAN is stored as not_applicable, with no bank name or BIC", async () => {
    mockRpcs({ outcome: "saved", changed_fields: ["iban"] });

    await saveStaffSection(LOHN, APPLICANT_ID, "bank", FOREIGN, VERSION);

    expect(identificationCalls()[0][1]).toMatchObject({
      p_bank_code: null,
      p_bank_name: null,
      p_bic: null,
      p_bank_lookup_status: "not_applicable",
    });
  });

  test.each([
    ["only the account holder changed", { outcome: "saved", changed_fields: ["account_holder"] }, COMMERZBANK],
    ["nothing changed", { outcome: "no_change", changed_fields: [] }, COMMERZBANK],
    ["a conflicting edit", { outcome: "conflict", changed_fields: [] }, DKB],
    ["the section is blocked (Office after the export, Lohn before it)", { outcome: "blocked", changed_fields: [], block_reason: "exported_locked" }, DKB],
  ])("no identification is written when %s", async (_label, update, form) => {
    mockRpcs(update);

    await saveStaffSection(OFFICE, APPLICANT_ID, "bank", form, VERSION);

    expect(identificationCalls()).toHaveLength(0);
  });

  test("other sections never touch the bank identification", async () => {
    rpcMock.mockImplementation(async (name: string) => {
      if (name === "staff_get_applicant_section") {
        return { data: [{ can_edit: true, block_reason: null, version: VERSION, values: { tax_id: null } }], error: null };
      }
      if (name === "staff_update_applicant_profile") return { data: [{ outcome: "saved", block_reason: null, changed_fields: ["tax_id"] }], error: null };
      throw new Error(`unexpected rpc ${name}`);
    });

    await saveStaffSection(OFFICE, APPLICANT_ID, "tax", { taxId: "01234567896" }, VERSION);

    expect(identificationCalls()).toHaveLength(0);
  });

  test("a failing identification never fails the already committed correction and logs only the error code", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    mockRpcs({ outcome: "saved", changed_fields: ["iban"] }, { error: { code: "XX000", message: "IBAN DE02120300000000202051 leaked" } });

    const result = await saveStaffSection(OFFICE, APPLICANT_ID, "bank", DKB, VERSION);

    expect(result).toMatchObject({ success: true, outcome: "saved" });
    expect(consoleError).toHaveBeenCalledWith("staff edit: set_bank_identification failed", { code: "XX000" });
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain("DE02120300000000202051");
  });

  test("the Lohn Zvoove reminder behavior is unchanged", async () => {
    mockRpcs({ outcome: "saved", changed_fields: ["iban"] });

    const result = await saveStaffSection(LOHN, APPLICANT_ID, "bank", DKB, VERSION);

    expect(result).toMatchObject({ success: true, zvooveReminder: true });
  });

  test("the identification parameters are never read from the submitted form: extra keys are refused", async () => {
    mockRpcs({ outcome: "saved", changed_fields: ["iban"] });

    const result = await saveStaffSection(OFFICE, APPLICANT_ID, "bank", { ...DKB, bankName: "Fake Bank", bic: "FAKEDEFFXXX" }, VERSION);

    expect(result).toMatchObject({ success: false, kind: "validation" });
    expect(rpcMock.mock.calls.map(([name]) => name)).not.toContain("staff_update_applicant_profile");
    expect(identificationCalls()).toHaveLength(0);
  });
});
