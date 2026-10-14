import { beforeEach, describe, expect, test, vi } from "vitest";

// EIN-01C: deriving a MISSING bank identification before a submission snapshot is taken.
// The database enforces the safety rules (tests/integration/database/submission-bank-evidence.test.ts);
// this file pins what the application sends and that nothing here can stop a submission.
vi.mock("server-only", () => ({}));

const { rpcMock, maybeSingleMock } = vi.hoisted(() => ({ rpcMock: vi.fn(), maybeSingleMock: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    rpc: rpcMock,
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: maybeSingleMock }) }) }),
  }),
}));

const { ensureBankIdentification } = await import("@/lib/bank/ensure-identification");
const { BANK_DIRECTORY_VERSION } = await import("@/lib/bank/directory");

const APPLICANT = "11111111-1111-4111-8111-111111111111";
const GERMAN_KNOWN = "DE89370400440532013000";
const GERMAN_UNKNOWN = "DE37999999990123456789";
const FOREIGN = "GB29NWBK60161331926819";

let consoleError: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  rpcMock.mockReset();
  maybeSingleMock.mockReset();
  rpcMock.mockResolvedValue({ data: "identified", error: null });
  consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
});

const stored = (iban: string | null, status: string | null = null) =>
  maybeSingleMock.mockResolvedValue({ data: { iban, bank_lookup_status: status }, error: null });

describe("ensureBankIdentification", () => {
  test("a saved IBAN without identification: the server-derived identification goes to derive_missing_bank_identification", async () => {
    stored(GERMAN_KNOWN);
    await ensureBankIdentification(APPLICANT);
    expect(rpcMock).toHaveBeenCalledTimes(1);
    const [name, params] = rpcMock.mock.calls[0];
    expect(name).toBe("derive_missing_bank_identification");
    expect(params).toMatchObject({
      p_applicant_id: APPLICANT,
      p_bank_code: "37040044",
      p_bank_lookup_status: "identified",
      p_bank_directory_version: BANK_DIRECTORY_VERSION,
    });
    expect(typeof params.p_bank_name).toBe("string");
    // The IBAN itself is never sent: the database compares against the IBAN it stores.
    expect(JSON.stringify(params)).not.toContain(GERMAN_KNOWN);
  });

  test("an unknown German bank is derived as not_found, with no invented name or BIC", async () => {
    stored(GERMAN_UNKNOWN);
    await ensureBankIdentification(APPLICANT);
    expect(rpcMock.mock.calls[0][1]).toMatchObject({
      p_bank_code: "99999999",
      p_bank_name: null,
      p_bic: null,
      p_bank_lookup_status: "not_found",
    });
  });

  test("a foreign IBAN is derived as not_applicable", async () => {
    stored(FOREIGN);
    await ensureBankIdentification(APPLICANT);
    expect(rpcMock.mock.calls[0][1]).toMatchObject({
      p_bank_code: null,
      p_bank_name: null,
      p_bic: null,
      p_bank_lookup_status: "not_applicable",
    });
  });

  test.each(["identified", "not_found", "not_applicable"])(
    "an existing %s identification is never touched (no write, no newer directory edition)",
    async (status) => {
      stored(GERMAN_KNOWN, status);
      await ensureBankIdentification(APPLICANT);
      expect(rpcMock).not.toHaveBeenCalled();
    },
  );

  test.each([null, "", "not an iban", "DE00 0000 0000 0000 0000 00"])("nothing to identify for the IBAN %j", async (iban) => {
    stored(iban);
    await ensureBankIdentification(APPLICANT);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  test("no profile row: nothing happens", async () => {
    maybeSingleMock.mockResolvedValue({ data: null, error: null });
    await ensureBankIdentification(APPLICANT);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  describe("never stops a submission", () => {
    test("a read error is logged by code and swallowed", async () => {
      maybeSingleMock.mockResolvedValue({ data: null, error: { code: "XX000", message: `boom ${GERMAN_KNOWN}` } });
      await expect(ensureBankIdentification(APPLICANT)).resolves.toBeUndefined();
      expect(rpcMock).not.toHaveBeenCalled();
      expect(JSON.stringify(consoleError.mock.calls)).not.toContain(GERMAN_KNOWN);
    });

    test("an RPC error is logged by code and swallowed", async () => {
      stored(GERMAN_KNOWN);
      rpcMock.mockResolvedValue({ data: null, error: { code: "P0004", message: `bad ${GERMAN_KNOWN}` } });
      await expect(ensureBankIdentification(APPLICANT)).resolves.toBeUndefined();
      expect(consoleError).toHaveBeenCalledWith("Failed to derive missing bank identification", { code: "P0004" });
      expect(JSON.stringify(consoleError.mock.calls)).not.toContain(GERMAN_KNOWN);
    });

    test("an exception is swallowed and logged without any value", async () => {
      maybeSingleMock.mockRejectedValue(new Error(`network down ${GERMAN_KNOWN}`));
      await expect(ensureBankIdentification(APPLICANT)).resolves.toBeUndefined();
      expect(JSON.stringify(consoleError.mock.calls)).not.toContain(GERMAN_KNOWN);
    });

    test("a database answer of 'nothing stored' (null) is fine too", async () => {
      stored(GERMAN_KNOWN);
      rpcMock.mockResolvedValue({ data: null, error: null });
      await expect(ensureBankIdentification(APPLICANT)).resolves.toBeUndefined();
    });
  });
});
