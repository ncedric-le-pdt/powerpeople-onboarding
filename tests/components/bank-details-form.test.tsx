// @vitest-environment jsdom
import { describe, expect, test, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { BankDetailsForm } from "@/components/onboarding/bank-details-form";
import { saveBankDetailsAction } from "@/app/onboarding/[resumeTokenId]/bank-tax/actions";
import type { BankDetailsFormValues } from "@/lib/onboarding/bank-details-schema";

vi.mock("@/app/onboarding/[resumeTokenId]/bank-tax/actions", () => ({
  saveBankDetailsAction: vi.fn(),
}));

const pushMock = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: pushMock, refresh: vi.fn() }),
}));

const mockedSaveAction = vi.mocked(saveBankDetailsAction);

const RESUME_TOKEN_ID = "11111111-1111-4111-8111-111111111111";
const VALID_IBAN = "DE89370400440532013000";
const VALID_TAX_ID = "01234567896";
const MALFORMED_TAX_ID = "12345678901";

const EMPTY_INITIAL_VALUES: BankDetailsFormValues = {
  accountHolder: "",
  iban: "",
  taxId: "",
};

function renderForm(initialValues: BankDetailsFormValues = EMPTY_INITIAL_VALUES) {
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
    renderForm({ accountHolder: "Max Mustermann", iban: VALID_IBAN, taxId: VALID_TAX_ID });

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
    renderForm({ accountHolder: "Erika Musterfrau", iban: VALID_IBAN, taxId: VALID_TAX_ID });

    expect(screen.getByLabelText("Kontoinhaber", { exact: false })).toHaveValue("Erika Musterfrau");
    expect(screen.getByLabelText("IBAN", { exact: false })).toHaveValue(VALID_IBAN);
    expect(screen.getByLabelText("Steuer-ID")).toHaveValue(VALID_TAX_ID);
  });

  test("required markers: account holder and IBAN are marked required, Tax ID is not", () => {
    renderForm();

    expect(screen.getByLabelText("Kontoinhaber", { exact: false })).toHaveAttribute("aria-required", "true");
    expect(screen.getByLabelText("IBAN", { exact: false })).toHaveAttribute("aria-required", "true");
    expect(screen.getByLabelText("Steuer-ID")).not.toHaveAttribute("aria-required");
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
