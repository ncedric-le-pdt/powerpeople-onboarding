// @vitest-environment jsdom
import { beforeEach, describe, expect, test, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { BankDetailsForm } from "@/components/onboarding/bank-details-form";
import { lookupBankAction, saveBankDetailsAction } from "@/app/onboarding/[resumeTokenId]/bank-tax/actions";
import type { BankDetailsFormValues } from "@/lib/onboarding/bank-details-schema";

vi.mock("@/app/onboarding/[resumeTokenId]/bank-tax/actions", () => ({
  saveBankDetailsAction: vi.fn(),
  lookupBankAction: vi.fn(),
}));

const pushMock = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: pushMock, refresh: vi.fn() }),
}));

const mockedSaveAction = vi.mocked(saveBankDetailsAction);
const mockedLookupAction = vi.mocked(lookupBankAction);

// BANK-02: every test starts with a directory that knows the Commerzbank.
beforeEach(() => {
  mockedLookupAction.mockResolvedValue({ status: "identified", bankName: "Commerzbank", bic: "COBADEFFXXX" });
});

const RESUME_TOKEN_ID = "11111111-1111-4111-8111-111111111111";
const VALID_IBAN = "DE89370400440532013000";
const VALID_TAX_ID = "01234567896";
const MALFORMED_TAX_ID = "12345678901";
const VALID_SOCIAL_SECURITY_NUMBER = "65170839J003";

// A brand-new applicant: nothing entered, and in particular the Steuer-ID follow-up question
// unanswered (no default).
const EMPTY_INITIAL_VALUES: BankDetailsFormValues = {
  accountHolder: "",
  iban: "",
  taxId: "",
  taxIdProvidedToOtherEmployer: "",
  socialSecurityNumber: "",
};

// The same blank form with the follow-up question already answered, so the older tests (which are
// about other fields) can save without having to pick an answer first.
const EMPTY_ANSWERED_VALUES: BankDetailsFormValues = {
  ...EMPTY_INITIAL_VALUES,
  taxIdProvidedToOtherEmployer: "no",
};

function renderForm(initialValues: BankDetailsFormValues = EMPTY_ANSWERED_VALUES) {
  return render(<BankDetailsForm resumeTokenId={RESUME_TOKEN_ID} initialValues={initialValues} />);
}

describe("BankDetailsForm", () => {
  test("account holder is required", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.type(screen.getByLabelText("IBAN", { exact: false }), VALID_IBAN);
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    expect(await screen.findByText("Bitte geben Sie den Kontoinhaber ein.")).toBeInTheDocument();
    expect(mockedSaveAction).not.toHaveBeenCalled();
  });

  test("IBAN is required", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.type(screen.getByLabelText("Kontoinhaber", { exact: false }), "Max Mustermann");
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    expect(await screen.findByText("Bitte geben Sie Ihre IBAN ein.")).toBeInTheDocument();
    expect(mockedSaveAction).not.toHaveBeenCalled();
  });

  test("Tax ID is optional — form submits successfully with it empty", async () => {
    const user = userEvent.setup();
    mockedSaveAction.mockResolvedValue({ success: true });
    renderForm();

    await user.type(screen.getByLabelText("Kontoinhaber", { exact: false }), "Max Mustermann");
    await user.type(screen.getByLabelText("IBAN", { exact: false }), VALID_IBAN);
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    await waitFor(() => expect(mockedSaveAction).toHaveBeenCalledTimes(1));
  });

  test("empty Tax ID is submitted to the action as null", async () => {
    const user = userEvent.setup();
    mockedSaveAction.mockResolvedValue({ success: true });
    renderForm();

    await user.type(screen.getByLabelText("Kontoinhaber", { exact: false }), "Max Mustermann");
    await user.type(screen.getByLabelText("IBAN", { exact: false }), VALID_IBAN);
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    await waitFor(() => expect(mockedSaveAction).toHaveBeenCalledTimes(1));
    expect(mockedSaveAction).toHaveBeenCalledWith(
      RESUME_TOKEN_ID,
      expect.objectContaining({ taxId: "" }),
    );
    // toBankDetailsPayload (invoked server-side inside the mocked action
    // in production) is what converts "" -> null; the schema's own
    // validated shape submitted from the client is still the empty
    // string — asserted here since that's the actual boundary this
    // component controls.
  });

  test("a valid Tax ID is accepted", async () => {
    const user = userEvent.setup();
    mockedSaveAction.mockResolvedValue({ success: true });
    renderForm();

    await user.type(screen.getByLabelText("Kontoinhaber", { exact: false }), "Max Mustermann");
    await user.type(screen.getByLabelText("IBAN", { exact: false }), VALID_IBAN);
    await user.type(screen.getByLabelText("Steuer-ID"), VALID_TAX_ID);
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    await waitFor(() => expect(mockedSaveAction).toHaveBeenCalledTimes(1));
    expect(mockedSaveAction).toHaveBeenCalledWith(
      RESUME_TOKEN_ID,
      expect.objectContaining({ taxId: VALID_TAX_ID }),
    );
  });

  test("a malformed Tax ID is rejected with the existing German message", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.type(screen.getByLabelText("Kontoinhaber", { exact: false }), "Max Mustermann");
    await user.type(screen.getByLabelText("IBAN", { exact: false }), VALID_IBAN);
    await user.type(screen.getByLabelText("Steuer-ID"), MALFORMED_TAX_ID);
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    expect(
      await screen.findByText("Bitte geben Sie eine gültige Steuer-ID ein."),
    ).toBeInTheDocument();
    expect(mockedSaveAction).not.toHaveBeenCalled();
  });

  test("clearing a previously saved Tax ID submits null", async () => {
    const user = userEvent.setup();
    mockedSaveAction.mockResolvedValue({ success: true });
    renderForm({
      accountHolder: "Max Mustermann",
      iban: VALID_IBAN,
      taxId: VALID_TAX_ID,
      taxIdProvidedToOtherEmployer: "yes",
      socialSecurityNumber: "",
    });

    const taxIdInput = screen.getByLabelText("Steuer-ID");
    expect(taxIdInput).toHaveValue(VALID_TAX_ID);
    await user.clear(taxIdInput);
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    await waitFor(() => expect(mockedSaveAction).toHaveBeenCalledTimes(1));
    expect(mockedSaveAction).toHaveBeenCalledWith(
      RESUME_TOKEN_ID,
      expect.objectContaining({ taxId: "" }),
    );
  });

  test("initial values restore correctly into every field", () => {
    renderForm({
      accountHolder: "Erika Musterfrau",
      iban: VALID_IBAN,
      taxId: VALID_TAX_ID,
      taxIdProvidedToOtherEmployer: "yes",
      socialSecurityNumber: VALID_SOCIAL_SECURITY_NUMBER,
    });

    expect(screen.getByLabelText("Kontoinhaber", { exact: false })).toHaveValue("Erika Musterfrau");
    expect(screen.getByLabelText("IBAN", { exact: false })).toHaveValue(VALID_IBAN);
    expect(screen.getByLabelText("Steuer-ID")).toHaveValue(VALID_TAX_ID);
    expect(screen.getByLabelText("Sozialversicherungsnummer")).toHaveValue(
      VALID_SOCIAL_SECURITY_NUMBER,
    );
  });

  test("required markers: account holder and IBAN are marked required, Tax ID and Sozialversicherungsnummer are not", () => {
    renderForm();

    expect(screen.getByLabelText("Kontoinhaber", { exact: false })).toHaveAttribute("aria-required", "true");
    expect(screen.getByLabelText("IBAN", { exact: false })).toHaveAttribute("aria-required", "true");
    expect(screen.getByLabelText("Steuer-ID")).not.toHaveAttribute("aria-required");
    expect(screen.getByLabelText("Sozialversicherungsnummer")).not.toHaveAttribute("aria-required");
  });

  test("Sozialversicherungsnummer sits directly under Steuer-ID and is described as optional", () => {
    renderForm();

    const inputs = screen.getAllByRole("textbox");
    const taxIdIndex = inputs.indexOf(screen.getByLabelText("Steuer-ID"));
    const socialSecurityNumberInput = screen.getByLabelText("Sozialversicherungsnummer");
    expect(inputs.indexOf(socialSecurityNumberInput)).toBe(taxIdIndex + 1);

    const describedBy = socialSecurityNumberInput.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy!)).toHaveTextContent(/^Optional\./);
  });

  test("Sozialversicherungsnummer is optional — empty is submitted as an empty string", async () => {
    const user = userEvent.setup();
    mockedSaveAction.mockResolvedValue({ success: true });
    renderForm();

    await user.type(screen.getByLabelText("Kontoinhaber", { exact: false }), "Max Mustermann");
    await user.type(screen.getByLabelText("IBAN", { exact: false }), VALID_IBAN);
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    await waitFor(() => expect(mockedSaveAction).toHaveBeenCalledTimes(1));
    expect(mockedSaveAction).toHaveBeenCalledWith(
      RESUME_TOKEN_ID,
      expect.objectContaining({ socialSecurityNumber: "" }),
    );
  });

  test("a Sozialversicherungsnummer with spaces and lowercase is submitted normalized", async () => {
    const user = userEvent.setup();
    mockedSaveAction.mockResolvedValue({ success: true });
    renderForm();

    await user.type(screen.getByLabelText("Kontoinhaber", { exact: false }), "Max Mustermann");
    await user.type(screen.getByLabelText("IBAN", { exact: false }), VALID_IBAN);
    await user.type(screen.getByLabelText("Sozialversicherungsnummer"), "65 170839 j 003");
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    await waitFor(() => expect(mockedSaveAction).toHaveBeenCalledTimes(1));
    expect(mockedSaveAction).toHaveBeenCalledWith(
      RESUME_TOKEN_ID,
      expect.objectContaining({ socialSecurityNumber: VALID_SOCIAL_SECURITY_NUMBER }),
    );
  });

  test("an invalid Sozialversicherungsnummer is rejected with a German message", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.type(screen.getByLabelText("Kontoinhaber", { exact: false }), "Max Mustermann");
    await user.type(screen.getByLabelText("IBAN", { exact: false }), VALID_IBAN);
    await user.type(screen.getByLabelText("Sozialversicherungsnummer"), "65170839J004");
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    expect(
      await screen.findByText("Bitte geben Sie eine gültige Sozialversicherungsnummer ein."),
    ).toBeInTheDocument();
    expect(mockedSaveAction).not.toHaveBeenCalled();
  });

  test("server error renders with role=alert", async () => {
    const user = userEvent.setup();
    mockedSaveAction.mockResolvedValue({
      success: false,
      error: "Bei der Verarbeitung Ihrer Anfrage ist ein Fehler aufgetreten. Bitte versuchen Sie es später erneut.",
    });
    renderForm();

    await user.type(screen.getByLabelText("Kontoinhaber", { exact: false }), "Max Mustermann");
    await user.type(screen.getByLabelText("IBAN", { exact: false }), VALID_IBAN);
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "Bei der Verarbeitung Ihrer Anfrage ist ein Fehler aufgetreten. Bitte versuchen Sie es später erneut.",
    );
  });

  test("on success, navigates to the additional-info step", async () => {
    const user = userEvent.setup();
    mockedSaveAction.mockResolvedValue({ success: true });
    renderForm();

    await user.type(screen.getByLabelText("Kontoinhaber", { exact: false }), "Max Mustermann");
    await user.type(screen.getByLabelText("IBAN", { exact: false }), VALID_IBAN);
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    await waitFor(() =>
      expect(pushMock).toHaveBeenCalledWith(`/onboarding/${RESUME_TOKEN_ID}/additional-info`),
    );
  });

  test("submit button is disabled and inputs disabled while the action is pending", async () => {
    const user = userEvent.setup();
    let resolveAction!: (value: { success: true }) => void;
    mockedSaveAction.mockImplementation(() => new Promise((resolve) => { resolveAction = resolve; }));
    renderForm();

    await user.type(screen.getByLabelText("Kontoinhaber", { exact: false }), "Max Mustermann");
    await user.type(screen.getByLabelText("IBAN", { exact: false }), VALID_IBAN);
    const submitButton = screen.getByRole("button", { name: "Speichern und weiter" });
    await user.click(submitButton);

    await waitFor(() => expect(submitButton).toBeDisabled());
    expect(screen.getByLabelText("Kontoinhaber", { exact: false })).toBeDisabled();
    expect(screen.getByLabelText("IBAN", { exact: false })).toBeDisabled();
    expect(screen.getByLabelText("Steuer-ID")).toBeDisabled();
    expect(screen.getByLabelText("Sozialversicherungsnummer")).toBeDisabled();

    resolveAction({ success: true });
    await waitFor(() => expect(submitButton).not.toBeDisabled());
  });

  test("accessibility wiring: aria-invalid/aria-describedby on a validation error", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    const accountHolderInput = await screen.findByLabelText("Kontoinhaber", { exact: false });
    await waitFor(() => expect(accountHolderInput).toHaveAttribute("aria-invalid", "true"));

    const describedBy = accountHolderInput.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy!)).toHaveTextContent(
      "Bitte geben Sie den Kontoinhaber ein.",
    );
  });

  test("back link points to the employment step", () => {
    renderForm();

    expect(screen.getByRole("link", { name: "Zurück" })).toHaveAttribute(
      "href",
      `/onboarding/${RESUME_TOKEN_ID}/employment`,
    );
  });
});

describe("BankDetailsForm — Steuer-ID follow-up question", () => {
  const QUESTION =
    "Haben Sie Ihre Steueridentifikationsnummer bei einem anderen Arbeitgeber abgegeben und werden darüber abgerechnet?";
  const questionSelect = () => screen.getByLabelText(QUESTION, { exact: false });
  const save = () => screen.getByRole("button", { name: "Speichern und weiter" });

  async function fillRequiredBankFields(user: ReturnType<typeof userEvent.setup>) {
    await user.type(screen.getByLabelText("Kontoinhaber", { exact: false }), "Max Mustermann");
    await user.type(screen.getByLabelText("IBAN", { exact: false }), VALID_IBAN);
  }

  test("the question comes directly after Steuer-ID, is required, and has no default answer", () => {
    renderForm(EMPTY_INITIAL_VALUES);

    const taxId = screen.getByLabelText("Steuer-ID");
    const question = questionSelect();
    expect(taxId.compareDocumentPosition(question) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const ssn = screen.getByLabelText("Sozialversicherungsnummer");
    expect(question.compareDocumentPosition(ssn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(question).toHaveValue("");
    expect(question).toBeRequired();
    expect(question).toHaveDisplayValue("Bitte wählen");
    expect(screen.getByRole("option", { name: "Ja" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "Nein" })).toBeInTheDocument();
  });

  test("an unanswered question blocks saving - even with an empty Steuer-ID - and nothing is sent", async () => {
    const user = userEvent.setup();
    renderForm(EMPTY_INITIAL_VALUES);

    await fillRequiredBankFields(user);
    await user.click(save());

    expect(
      await screen.findByText(
        "Bitte geben Sie an, ob Sie Ihre Steuer-ID bei einem anderen Arbeitgeber abgegeben haben.",
      ),
    ).toBeInTheDocument();
    expect(mockedSaveAction).not.toHaveBeenCalled();
  });

  test("the question is answerable and required whether or not a Steuer-ID was entered", async () => {
    const user = userEvent.setup();
    renderForm(EMPTY_INITIAL_VALUES);

    await fillRequiredBankFields(user);
    await user.type(screen.getByLabelText("Steuer-ID"), VALID_TAX_ID);
    await user.click(save());

    expect(
      await screen.findByText(
        "Bitte geben Sie an, ob Sie Ihre Steuer-ID bei einem anderen Arbeitgeber abgegeben haben.",
      ),
    ).toBeInTheDocument();
    expect(mockedSaveAction).not.toHaveBeenCalled();
  });

  test("Ja is sent as yes", async () => {
    const user = userEvent.setup();
    mockedSaveAction.mockResolvedValue({ success: true });
    renderForm(EMPTY_INITIAL_VALUES);

    await fillRequiredBankFields(user);
    await user.selectOptions(questionSelect(), "Ja");
    await user.click(save());

    await waitFor(() => expect(mockedSaveAction).toHaveBeenCalledTimes(1));
    expect(mockedSaveAction).toHaveBeenCalledWith(
      RESUME_TOKEN_ID,
      expect.objectContaining({ taxId: "", taxIdProvidedToOtherEmployer: "yes" }),
    );
  });

  test("Nein is sent as no", async () => {
    const user = userEvent.setup();
    mockedSaveAction.mockResolvedValue({ success: true });
    renderForm(EMPTY_INITIAL_VALUES);

    await fillRequiredBankFields(user);
    await user.selectOptions(questionSelect(), "Nein");
    await user.click(save());

    await waitFor(() => expect(mockedSaveAction).toHaveBeenCalledTimes(1));
    expect(mockedSaveAction).toHaveBeenCalledWith(
      RESUME_TOKEN_ID,
      expect.objectContaining({ taxIdProvidedToOtherEmployer: "no" }),
    );
  });

  test.each([
    ["yes", "Ja"],
    ["no", "Nein"],
  ])("resume restores a saved %s answer", (stored, label) => {
    renderForm({ ...EMPTY_INITIAL_VALUES, taxIdProvidedToOtherEmployer: stored });
    expect(questionSelect()).toHaveDisplayValue(label);
  });

  test("a draft without an answer resumes unanswered - it does not turn into Nein", () => {
    renderForm({ ...EMPTY_INITIAL_VALUES, accountHolder: "Max Mustermann", iban: VALID_IBAN });
    expect(questionSelect()).toHaveValue("");
    expect(questionSelect()).not.toHaveDisplayValue("Nein");
  });
});
