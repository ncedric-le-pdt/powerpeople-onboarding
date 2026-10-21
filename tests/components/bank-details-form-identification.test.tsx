// @vitest-environment jsdom
import { beforeEach, describe, expect, test, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { BankDetailsForm } from "@/components/onboarding/bank-details-form";
import { lookupBankAction, saveBankDetailsAction } from "@/app/onboarding/[resumeTokenId]/bank-tax/actions";
import type { BankDetailsFormValues } from "@/lib/onboarding/bank-details-schema";
import type { BankLookupResponse } from "@/lib/bank/types";

// BANK-02: the applicant sees the bank behind a valid German IBAN BEFORE saving.

vi.mock("@/app/onboarding/[resumeTokenId]/bank-tax/actions", () => ({
  saveBankDetailsAction: vi.fn(),
  lookupBankAction: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));

const mockedLookup = vi.mocked(lookupBankAction);
const mockedSave = vi.mocked(saveBankDetailsAction);

const RESUME_TOKEN_ID = "11111111-1111-4111-8111-111111111111";
const COMMERZBANK_IBAN = "DE89370400440532013000"; // BLZ 37040044
const COMMERZBANK_IBAN_OTHER_ACCOUNT = "DE62370400440532013001"; // same BLZ
const DKB_IBAN = "DE02120300000000202051"; // BLZ 12030000
const UNKNOWN_BLZ_IBAN = "DE37999999990123456789"; // BLZ 99999999, not in the directory
const FOREIGN_IBAN = "GB29NWBK60161331926819";

const COMMERZBANK: BankLookupResponse = { status: "identified", bankName: "Commerzbank", bic: "COBADEFFXXX" };
const DKB: BankLookupResponse = { status: "identified", bankName: "Deutsche Kreditbank Berlin", bic: "BYLADEM1001" };

const EMPTY: BankDetailsFormValues = { accountHolder: "", iban: "", taxId: "", taxIdProvidedToOtherEmployer: "no", socialSecurityNumber: "" };

function renderForm(props: Partial<React.ComponentProps<typeof BankDetailsForm>> = {}) {
  return render(<BankDetailsForm resumeTokenId={RESUME_TOKEN_ID} initialValues={EMPTY} {...props} />);
}

const notice = () => screen.getByTestId("bank-identification");
const ibanField = () => screen.getByLabelText("IBAN", { exact: false });

beforeEach(() => {
  mockedLookup.mockImplementation(async (_id, code) => {
    if (code === "37040044") return COMMERZBANK;
    if (code === "12030000") return DKB;
    return { status: "not_found" };
  });
});

describe("applicant bank identification", () => {
  test("shows nothing until the IBAN is complete and valid", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.type(ibanField(), "DE8937040044");

    expect(notice()).toBeEmptyDOMElement();
    expect(mockedLookup).not.toHaveBeenCalled();
  });

  test("a valid German IBAN shows the bank name and the BIC", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.type(ibanField(), COMMERZBANK_IBAN);

    expect(await screen.findByText("Commerzbank")).toBeInTheDocument();
    expect(screen.getByText("COBADEFFXXX")).toBeInTheDocument();
    expect(notice()).toHaveTextContent("Bank");
    expect(notice()).toHaveTextContent("BIC");
  });

  test("an IBAN typed with spaces and lowercase letters is identified the same way", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.type(ibanField(), "de89 3704 0044 0532 0130 00");

    expect(await screen.findByText("Commerzbank")).toBeInTheDocument();
  });

  test("only the 8-digit Bankleitzahl is sent for the lookup, never the IBAN", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.type(ibanField(), COMMERZBANK_IBAN);
    await screen.findByText("Commerzbank");

    expect(mockedLookup).toHaveBeenCalledTimes(1);
    expect(mockedLookup).toHaveBeenCalledWith(RESUME_TOKEN_ID, "37040044");
    expect(JSON.stringify(mockedLookup.mock.calls)).not.toContain("0532013000");
  });

  test("a bank without a published BIC says so instead of inventing one", async () => {
    mockedLookup.mockResolvedValue({ status: "identified", bankName: "Beispielbank", bic: null });
    const user = userEvent.setup();
    renderForm();

    await user.type(ibanField(), COMMERZBANK_IBAN);

    expect(await screen.findByText("Beispielbank")).toBeInTheDocument();
    expect(screen.getByText("Nicht veröffentlicht")).toBeInTheDocument();
  });

  test("an unknown Bankleitzahl shows a neutral message and does not block saving", async () => {
    mockedSave.mockResolvedValue({ success: true });
    const user = userEvent.setup();
    renderForm();

    await user.type(screen.getByLabelText("Kontoinhaber", { exact: false }), "Max Mustermann");
    await user.type(ibanField(), UNKNOWN_BLZ_IBAN);

    expect(await screen.findByText(/Bank nicht automatisch erkannt/)).toBeInTheDocument();
    expect(screen.queryByText("BIC")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));
    await waitFor(() => expect(mockedSave).toHaveBeenCalledTimes(1));
  });

  test("a foreign IBAN is accepted, shows a neutral message and triggers no lookup", async () => {
    mockedSave.mockResolvedValue({ success: true });
    const user = userEvent.setup();
    renderForm();

    await user.type(screen.getByLabelText("Kontoinhaber", { exact: false }), "Max Mustermann");
    await user.type(ibanField(), FOREIGN_IBAN);

    expect(await screen.findByText(/Bank nicht automatisch ermittelt/)).toBeInTheDocument();
    expect(mockedLookup).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));
    await waitFor(() => expect(mockedSave).toHaveBeenCalledTimes(1));
  });

  test("editing the IBAN never leaves the previous bank on screen", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.type(ibanField(), COMMERZBANK_IBAN);
    expect(await screen.findByText("Commerzbank")).toBeInTheDocument();

    // one character removed -> the IBAN is no longer valid -> nothing is shown
    await user.type(ibanField(), "{Backspace}");
    expect(screen.queryByText("Commerzbank")).not.toBeInTheDocument();
    expect(notice()).toBeEmptyDOMElement();

    // a different bank replaces it
    await user.clear(ibanField());
    await user.type(ibanField(), DKB_IBAN);
    expect(await screen.findByText("Deutsche Kreditbank Berlin")).toBeInTheDocument();
    expect(screen.queryByText("Commerzbank")).not.toBeInTheDocument();
    expect(screen.getByText("BYLADEM1001")).toBeInTheDocument();
  });

  test("a slow answer for a previous IBAN is never shown for the current one", async () => {
    let resolveFirst: (value: BankLookupResponse) => void = () => {};
    mockedLookup.mockImplementation((_id, code) =>
      code === "37040044"
        ? new Promise<BankLookupResponse>((resolve) => {
            resolveFirst = resolve;
          })
        : Promise.resolve(DKB),
    );
    const user = userEvent.setup();
    renderForm();

    await user.type(ibanField(), COMMERZBANK_IBAN);
    expect(screen.getByText("Bank wird ermittelt …")).toBeInTheDocument();

    await user.clear(ibanField());
    await user.type(ibanField(), DKB_IBAN);
    expect(await screen.findByText("Deutsche Kreditbank Berlin")).toBeInTheDocument();

    await act(async () => resolveFirst(COMMERZBANK));
    expect(screen.queryByText("Commerzbank")).not.toBeInTheDocument();
    expect(screen.getByText("Deutsche Kreditbank Berlin")).toBeInTheDocument();
  });

  test("shows a loading state while the lookup is pending", async () => {
    mockedLookup.mockImplementation(() => new Promise<BankLookupResponse>(() => {}));
    const user = userEvent.setup();
    renderForm();

    await user.type(ibanField(), COMMERZBANK_IBAN);

    expect(screen.getByText("Bank wird ermittelt …")).toBeInTheDocument();
  });

  test("the same Bankleitzahl is looked up only once", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.type(ibanField(), COMMERZBANK_IBAN);
    await screen.findByText("Commerzbank");

    await user.clear(ibanField());
    await user.type(ibanField(), COMMERZBANK_IBAN_OTHER_ACCOUNT);

    expect(await screen.findByText("Commerzbank")).toBeInTheDocument();
    expect(mockedLookup).toHaveBeenCalledTimes(1);
  });

  test("a saved IBAN shows its bank immediately without any lookup request", () => {
    renderForm({
      initialValues: { ...EMPTY, iban: COMMERZBANK_IBAN },
      initialBankLookup: { bankCode: "37040044", response: { status: "identified", bankName: "Commerzbank", bic: "COBADEFFXXX" } },
    });

    expect(screen.getByText("Commerzbank")).toBeInTheDocument();
    expect(mockedLookup).not.toHaveBeenCalled();
  });

  test("a failed lookup shows a neutral message, never blocks saving, and is not retried in a loop", async () => {
    mockedLookup.mockRejectedValue(new Error("network"));
    mockedSave.mockResolvedValue({ success: true });
    const user = userEvent.setup();
    renderForm();

    await user.type(screen.getByLabelText("Kontoinhaber", { exact: false }), "Max Mustermann");
    await user.type(ibanField(), COMMERZBANK_IBAN);

    expect(await screen.findByText(/Die Bank konnte gerade nicht ermittelt werden/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));
    await waitFor(() => expect(mockedSave).toHaveBeenCalledTimes(1));
    expect(mockedLookup).toHaveBeenCalledTimes(1);
  });

  test("the save action receives only the four form values - no bank metadata from the browser", async () => {
    mockedSave.mockResolvedValue({ success: true });
    const user = userEvent.setup();
    renderForm();

    await user.type(screen.getByLabelText("Kontoinhaber", { exact: false }), "Max Mustermann");
    await user.type(ibanField(), COMMERZBANK_IBAN);
    await screen.findByText("Commerzbank");
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    await waitFor(() => expect(mockedSave).toHaveBeenCalledTimes(1));
    const [, payload] = mockedSave.mock.calls[0];
    expect(Object.keys(payload).sort()).toEqual(["accountHolder", "iban", "socialSecurityNumber", "taxId", "taxIdProvidedToOtherEmployer"]);
    expect(mockedSave.mock.calls[0]).toHaveLength(2);
  });

  test("bank name and BIC are results, not inputs", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.type(ibanField(), COMMERZBANK_IBAN);
    await screen.findByText("Commerzbank");

    expect(screen.queryByLabelText("Bank", { exact: true })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("BIC", { exact: true })).not.toBeInTheDocument();
    expect(screen.getAllByRole("textbox")).toHaveLength(4);
  });
});
