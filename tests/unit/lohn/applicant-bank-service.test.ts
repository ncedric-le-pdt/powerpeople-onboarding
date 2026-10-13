import { beforeEach, describe, expect, test, vi } from "vitest";

const { rpcMock } = vi.hoisted(() => ({ rpcMock: vi.fn() }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({ rpc: rpcMock }),
}));

import { getLohnApplicantBank } from "@/lib/lohn/applicant-bank-service";

const LOHN_USER_ID = "22222222-2222-4222-8222-222222222222";
const APPLICANT_ID = "11111111-1111-4111-8111-111111111111";

const ROW = {
  account_holder: "Erika Mustermann",
  iban: "DE89370400440532013000",
  bank_code: "37040044",
  bank_name: "Commerzbank",
  bic: "COBADEFFXXX",
  bank_lookup_status: "identified",
  bank_directory_version: "2026-09-07",
  bank_identified_at: "2026-10-14T09:00:00Z",
};

beforeEach(() => {
  rpcMock.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("getLohnApplicantBank", () => {
  test("asks lohn_get_applicant_bank with only the verified Lohn user id and the applicant id", async () => {
    rpcMock.mockResolvedValue({ data: [ROW], error: null });

    await getLohnApplicantBank(LOHN_USER_ID, APPLICANT_ID);

    expect(rpcMock).toHaveBeenCalledWith("lohn_get_applicant_bank", { p_lohn_user_id: LOHN_USER_ID, p_applicant_id: APPLICANT_ID });
  });

  test("maps holder, IBAN and the stored identification", async () => {
    rpcMock.mockResolvedValue({ data: [ROW], error: null });

    expect(await getLohnApplicantBank(LOHN_USER_ID, APPLICANT_ID)).toEqual({
      status: "found",
      bank: {
        accountHolder: "Erika Mustermann",
        iban: "DE89370400440532013000",
        bankIdentification: {
          status: "identified",
          bankCode: "37040044",
          bankName: "Commerzbank",
          bic: "COBADEFFXXX",
          directoryVersion: "2026-09-07",
          identifiedAt: "2026-10-14T09:00:00Z",
        },
      },
    });
  });

  test("an applicant saved before BANK-02 has no stored identification", async () => {
    rpcMock.mockResolvedValue({
      data: [{ ...ROW, bank_code: null, bank_name: null, bic: null, bank_lookup_status: null, bank_directory_version: null, bank_identified_at: null }],
      error: null,
    });

    const result = await getLohnApplicantBank(LOHN_USER_ID, APPLICANT_ID);

    expect(result.status === "found" && result.bank.bankIdentification.status).toBeNull();
  });

  test("P0002 (not in this Lohn user's population) and an empty result are not_found", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { code: "P0002" } });
    expect(await getLohnApplicantBank(LOHN_USER_ID, APPLICANT_ID)).toEqual({ status: "not_found" });

    rpcMock.mockResolvedValue({ data: [], error: null });
    expect(await getLohnApplicantBank(LOHN_USER_ID, APPLICANT_ID)).toEqual({ status: "not_found" });
  });

  test("any other failure degrades to 'unavailable' and logs only the code - never the IBAN or the holder", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    rpcMock.mockResolvedValue({ data: null, error: { code: "42501", message: "DE89370400440532013000 Erika Mustermann" } });

    expect(await getLohnApplicantBank(LOHN_USER_ID, APPLICANT_ID)).toEqual({ status: "unavailable" });

    expect(consoleError).toHaveBeenCalledWith("Failed to load lohn applicant bank", { code: "42501" });
    expect(JSON.stringify(consoleError.mock.calls)).not.toMatch(/DE89|Mustermann/);
  });
});
