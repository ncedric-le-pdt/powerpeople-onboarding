import { beforeEach, describe, expect, test, vi } from "vitest";

const { rpcMock, selectMock } = vi.hoisted(() => ({ rpcMock: vi.fn(), selectMock: vi.fn() }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    rpc: rpcMock,
    from: () => ({ select: selectMock }),
  }),
}));

import { loadBankDetailsDraft, saveBankDetails } from "@/lib/applicants/profile-service";
import { identifyBankFromIban } from "@/lib/bank/directory";

const APPLICANT_ID = "33333333-3333-4333-8333-333333333333";
const PAYLOAD = { accountHolder: "Erika Mustermann", iban: "DE89370400440532013000", taxId: null, taxIdProvidedToOtherEmployer: true, socialSecurityNumber: null };

beforeEach(() => {
  rpcMock.mockReset().mockResolvedValue({ error: null });
  selectMock.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("saveBankDetails (BANK-02)", () => {
  test("writes the server-derived identification in the same RPC as the IBAN", async () => {
    await saveBankDetails(APPLICANT_ID, PAYLOAD, identifyBankFromIban(PAYLOAD.iban));

    expect(rpcMock).toHaveBeenCalledTimes(1);
    expect(rpcMock).toHaveBeenCalledWith("update_bank_details", {
      p_applicant_id: APPLICANT_ID,
      p_account_holder: "Erika Mustermann",
      p_iban: "DE89370400440532013000",
      p_tax_id: null,
      p_tax_id_provided_to_other_employer: true,
      p_social_security_number: null,
      p_bank_code: "37040044",
      p_bank_name: "Commerzbank",
      p_bic: "COBADEFFXXX",
      p_bank_lookup_status: "identified",
      p_bank_directory_version: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
    });
  });

  test("without an identification the RPC clears every bank column, so an old bank cannot outlive a changed IBAN", async () => {
    await saveBankDetails(APPLICANT_ID, PAYLOAD);

    expect(rpcMock.mock.calls[0][1]).toMatchObject({
      p_bank_code: null,
      p_bank_name: null,
      p_bic: null,
      p_bank_lookup_status: null,
      p_bank_directory_version: null,
    });
  });

  test("a failure returns the generic message and logs only the error code", async () => {
    rpcMock.mockResolvedValue({ error: { code: "23514", message: "IBAN DE89370400440532013000 failed" } });
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await saveBankDetails(APPLICANT_ID, PAYLOAD, identifyBankFromIban(PAYLOAD.iban));

    expect(result.success).toBe(false);
    expect(consoleError).toHaveBeenCalledWith("Failed to save bank details", { code: "23514" });
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain("DE89370400440532013000");
  });
});

describe("loadBankDetailsDraft (BANK-02)", () => {
  function mockRow(row: Record<string, unknown> | null, error: { code?: string } | null = null) {
    selectMock.mockReturnValue({ eq: () => ({ maybeSingle: async () => ({ data: row, error }) }) });
  }

  test("reads only the bank columns plus the identification and maps them", async () => {
    mockRow({
      account_holder: "Erika Mustermann",
      iban: "DE89370400440532013000",
      tax_id: null,
      social_security_number: null,
      bank_code: "37040044",
      bank_name: "Commerzbank",
      bic: "COBADEFFXXX",
      bank_lookup_status: "identified",
      bank_directory_version: "2026-09-07",
      bank_identified_at: "2026-10-14T09:00:00Z",
    });

    const draft = await loadBankDetailsDraft(APPLICANT_ID);

    expect(selectMock).toHaveBeenCalledWith(
      "account_holder, iban, tax_id, tax_id_provided_to_other_employer, social_security_number, bank_code, bank_name, bic, bank_lookup_status, bank_directory_version, bank_identified_at",
    );
    expect(draft?.bankIdentification).toEqual({
      status: "identified",
      bankCode: "37040044",
      bankName: "Commerzbank",
      bic: "COBADEFFXXX",
      directoryVersion: "2026-09-07",
      identifiedAt: "2026-10-14T09:00:00Z",
    });
  });

  test("a row saved before BANK-02 maps to 'never determined'", async () => {
    mockRow({
      account_holder: "Erika Mustermann",
      iban: "DE89370400440532013000",
      tax_id: null,
      social_security_number: null,
      bank_code: null,
      bank_name: null,
      bic: null,
      bank_lookup_status: null,
      bank_directory_version: null,
      bank_identified_at: null,
    });

    expect((await loadBankDetailsDraft(APPLICANT_ID))?.bankIdentification.status).toBeNull();
  });

  test("no row and a failed read both return null", async () => {
    mockRow(null);
    expect(await loadBankDetailsDraft(APPLICANT_ID)).toBeNull();
    mockRow(null, { code: "42703" });
    expect(await loadBankDetailsDraft(APPLICANT_ID)).toBeNull();
  });
});
