import { beforeEach, describe, expect, test, vi } from "vitest";

// The applicant bank step's Server Actions (BANK-02): the lookup that shows the
// bank before saving, and the save that derives the identification itself.
const { cookiesMock, verifyMock, saveMock } = vi.hoisted(() => ({
  cookiesMock: vi.fn(),
  verifyMock: vi.fn(),
  saveMock: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: cookiesMock }));
vi.mock("@/lib/applicants/session-verification", () => ({ verifyApplicantSession: verifyMock }));
vi.mock("@/lib/applicants/profile-service", () => ({ saveBankDetails: saveMock }));

import { lookupBankAction, saveBankDetailsAction } from "@/app/onboarding/[resumeTokenId]/bank-tax/actions";
import { BANK_DIRECTORY_VERSION } from "@/lib/bank/directory";

const RESUME_TOKEN_ID = "11111111-1111-4111-8111-111111111111";
const APPLICANT_ID = "33333333-3333-4333-8333-333333333333";
const GENERIC = "Bei der Verarbeitung Ihrer Anfrage ist ein Fehler aufgetreten. Bitte versuchen Sie es später erneut.";

const FORM = {
  accountHolder: "Erika Mustermann",
  iban: "de89 3704 0044 0532 0130 00",
  taxId: "",
  taxIdProvidedToOtherEmployer: "yes",
  socialSecurityNumber: "",
};

beforeEach(() => {
  cookiesMock.mockReset().mockResolvedValue({ get: (name: string) => (name === "pp_onboarding_v1" ? { value: "raw-token" } : undefined) });
  verifyMock.mockReset().mockResolvedValue({ valid: true, applicantId: APPLICANT_ID });
  saveMock.mockReset().mockResolvedValue({ success: true });
});

describe("lookupBankAction", () => {
  test("answers from the directory for a Bankleitzahl, after verifying the applicant session", async () => {
    expect(await lookupBankAction(RESUME_TOKEN_ID, "37040044")).toEqual({
      status: "identified",
      bankName: "Commerzbank",
      bic: "COBADEFFXXX",
    });
    expect(verifyMock).toHaveBeenCalledWith(RESUME_TOKEN_ID, "raw-token");
  });

  test("an unknown Bankleitzahl is not_found; a bank without a BIC returns bic null", async () => {
    expect(await lookupBankAction(RESUME_TOKEN_ID, "99999999")).toEqual({ status: "not_found" });
    expect(await lookupBankAction(RESUME_TOKEN_ID, "60050009")).toMatchObject({ status: "identified", bic: null });
  });

  test.each(["", "1234567", "123456789", "3704004A", "37040044 ", "DE89370400440532013000"])(
    "refuses %j before touching the session or the directory",
    async (code) => {
      expect(await lookupBankAction(RESUME_TOKEN_ID, code)).toEqual({ status: "error" });
      expect(verifyMock).not.toHaveBeenCalled();
    },
  );

  test("answers nothing without a valid applicant session", async () => {
    verifyMock.mockResolvedValue({ valid: false });
    expect(await lookupBankAction(RESUME_TOKEN_ID, "37040044")).toEqual({ status: "error" });

    cookiesMock.mockResolvedValue({ get: () => undefined });
    expect(await lookupBankAction(RESUME_TOKEN_ID, "37040044")).toEqual({ status: "error" });

    expect(await lookupBankAction("not-a-uuid", "37040044")).toEqual({ status: "error" });
  });
});

describe("saveBankDetailsAction", () => {
  test("derives the identification on the server from the validated IBAN and hands it to the save", async () => {
    expect(await saveBankDetailsAction(RESUME_TOKEN_ID, FORM)).toEqual({ success: true });

    expect(saveMock).toHaveBeenCalledTimes(1);
    const [applicantId, payload, identification] = saveMock.mock.calls[0];
    expect(applicantId).toBe(APPLICANT_ID);
    expect(payload).toEqual({ accountHolder: "Erika Mustermann", iban: "DE89370400440532013000", taxId: null, taxIdProvidedToOtherEmployer: true, socialSecurityNumber: null });
    expect(identification).toEqual({
      status: "identified",
      bankCode: "37040044",
      bankName: "Commerzbank",
      bic: "COBADEFFXXX",
      directoryVersion: BANK_DIRECTORY_VERSION,
    });
  });

  test("never trusts bank data sent by the browser: it is dropped and replaced by the server's own result", async () => {
    const tampered = { ...FORM, bankName: "Fake Bank", bic: "FAKEDEFFXXX", bankCode: "00000000", bankLookupStatus: "identified" };

    await saveBankDetailsAction(RESUME_TOKEN_ID, tampered as never);

    const [, payload, identification] = saveMock.mock.calls[0];
    expect(Object.keys(payload).sort()).toEqual(["accountHolder", "iban", "socialSecurityNumber", "taxId", "taxIdProvidedToOtherEmployer"]);
    expect(identification).toMatchObject({ bankName: "Commerzbank", bic: "COBADEFFXXX", bankCode: "37040044" });
    expect(JSON.stringify(saveMock.mock.calls)).not.toContain("Fake Bank");
    expect(JSON.stringify(saveMock.mock.calls)).not.toContain("FAKEDEFFXXX");
  });

  test("an unknown German bank and a foreign IBAN are saved with their neutral identification - never blocked", async () => {
    await saveBankDetailsAction(RESUME_TOKEN_ID, { ...FORM, iban: "DE37999999990123456789" });
    expect(saveMock.mock.calls[0][2]).toEqual({ status: "not_found", bankCode: "99999999", directoryVersion: BANK_DIRECTORY_VERSION });

    await saveBankDetailsAction(RESUME_TOKEN_ID, { ...FORM, iban: "GB29NWBK60161331926819" });
    expect(saveMock.mock.calls[1][2]).toEqual({ status: "not_applicable", directoryVersion: BANK_DIRECTORY_VERSION });
  });

  test("existing validation still applies: an invalid IBAN or holder saves nothing", async () => {
    expect(await saveBankDetailsAction(RESUME_TOKEN_ID, { ...FORM, iban: "DE89370400440532013001" })).toEqual({ success: false, error: GENERIC });
    expect(await saveBankDetailsAction(RESUME_TOKEN_ID, { ...FORM, accountHolder: "   " })).toEqual({ success: false, error: GENERIC });
    expect(saveMock).not.toHaveBeenCalled();
  });

  test("without a valid applicant session nothing is saved", async () => {
    verifyMock.mockResolvedValue({ valid: false });
    expect(await saveBankDetailsAction(RESUME_TOKEN_ID, FORM)).toEqual({ success: false, error: GENERIC });

    verifyMock.mockResolvedValue({ valid: true, applicantId: APPLICANT_ID });
    expect(await saveBankDetailsAction("not-a-uuid", FORM)).toEqual({ success: false, error: GENERIC });
    cookiesMock.mockResolvedValue({ get: () => undefined });
    expect(await saveBankDetailsAction(RESUME_TOKEN_ID, FORM)).toEqual({ success: false, error: GENERIC });
    expect(saveMock).not.toHaveBeenCalled();
  });

  test("a failed save returns the service's message", async () => {
    saveMock.mockResolvedValue({ success: false, error: GENERIC });
    expect(await saveBankDetailsAction(RESUME_TOKEN_ID, FORM)).toEqual({ success: false, error: GENERIC });
  });
});

describe("logging", () => {
  test("neither action writes anything to the console - no IBAN, Bankleitzahl, bank name or holder is ever logged", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));

    await lookupBankAction(RESUME_TOKEN_ID, "37040044");
    await lookupBankAction(RESUME_TOKEN_ID, "99999999");
    await lookupBankAction(RESUME_TOKEN_ID, "bad");
    await saveBankDetailsAction(RESUME_TOKEN_ID, FORM);
    await saveBankDetailsAction(RESUME_TOKEN_ID, { ...FORM, iban: "DE89370400440532013001" });

    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });
});

