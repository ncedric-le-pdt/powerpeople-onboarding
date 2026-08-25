// @vitest-environment jsdom
import { describe, expect, test, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AddressForm } from "@/components/onboarding/address-form";
import { saveAddressAction } from "@/app/onboarding/[resumeTokenId]/address/actions";
import type { AddressFormValues } from "@/lib/onboarding/address-schema";

vi.mock("@/app/onboarding/[resumeTokenId]/address/actions", () => ({
  saveAddressAction: vi.fn(),
}));

const pushMock = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: pushMock, refresh: vi.fn() }),
}));

const mockedSaveAction = vi.mocked(saveAddressAction);

const RESUME_TOKEN_ID = "33333333-3333-4333-8333-333333333333";

const EMPTY_INITIAL_VALUES: AddressFormValues = {
  street: "",
  houseNumber: "",
  addressAddition: "",
  postalCode: "",
  city: "",
  country: "",
  contactPhone: "",
};

function renderForm(
  overrides: Partial<{ email: string | null; initialValues: AddressFormValues }> = {},
) {
  return render(
    <AddressForm
      resumeTokenId={RESUME_TOKEN_ID}
      email={overrides.email ?? "applicant@example.invalid"}
      initialValues={overrides.initialValues ?? EMPTY_INITIAL_VALUES}
    />,
  );
}

async function selectCountry(user: ReturnType<typeof userEvent.setup>, countryName: string) {
  const combobox = screen.getByLabelText("Land", { exact: false });
  await user.click(combobox);
  await user.type(combobox, countryName);
  const listbox = await screen.findByRole("listbox");
  const options = within(listbox).getAllByRole("option");
  expect(options).toHaveLength(1);
  await user.click(options[0]);
}

async function fillRequiredFields(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByLabelText("Straße", { exact: false }), "Musterstraße");
  await user.type(screen.getByLabelText("Hausnummer", { exact: false }), "12a");
  // 10115 is a real, single-locality Berlin PLZ — Stadt (and Land) are
  // auto-filled by this point, so they're not typed manually here.
  await user.type(screen.getByLabelText("Postleitzahl", { exact: false }), "10115");
  await waitFor(() => expect(screen.getByLabelText("Stadt", { exact: false })).toHaveValue("Berlin"));
  await selectCountry(user, "Deutschland");
  await user.type(screen.getByLabelText("Telefonnummer", { exact: false }), "+49 151 23456789");
}

describe("AddressForm", () => {
  test("renders all required address fields", () => {
    renderForm();

    expect(screen.getByLabelText("Straße", { exact: false })).toBeInTheDocument();
    expect(screen.getByLabelText("Hausnummer", { exact: false })).toBeInTheDocument();
    expect(screen.getByLabelText("Postleitzahl", { exact: false })).toBeInTheDocument();
    expect(screen.getByLabelText("Stadt", { exact: false })).toBeInTheDocument();
    expect(screen.getByLabelText("Land", { exact: false })).toBeInTheDocument();
    expect(screen.getByLabelText("Telefonnummer", { exact: false })).toBeInTheDocument();
  });

  test("address addition is optional — form submits successfully without it", async () => {
    const user = userEvent.setup();
    mockedSaveAction.mockResolvedValue({ success: true });
    renderForm();

    await fillRequiredFields(user);
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    await waitFor(() => expect(mockedSaveAction).toHaveBeenCalledTimes(1));
    expect(mockedSaveAction).toHaveBeenCalledWith(
      RESUME_TOKEN_ID,
      expect.objectContaining({ addressAddition: "" }),
    );
  });

  test.each([
    ["Straße", "Bitte geben Sie Ihre Straße ein."],
    ["Hausnummer", "Bitte geben Sie die Hausnummer ein."],
    ["Postleitzahl", "Bitte geben Sie Ihre Postleitzahl ein."],
    ["Stadt", "Bitte geben Sie Ihre Stadt ein."],
  ])("%s is required", async (_label, message) => {
    const user = userEvent.setup();
    renderForm();

    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(mockedSaveAction).not.toHaveBeenCalled();
  });

  test("email is displayed read-only and reflects the current behavior", () => {
    renderForm({ email: "applicant@example.invalid" });

    const emailInput = screen.getByLabelText("E-Mail-Adresse", { exact: false });
    expect(emailInput).toHaveValue("applicant@example.invalid");
    expect(emailInput).toHaveAttribute("readonly");
  });

  test("phone remains editable and is submitted with the edited value", async () => {
    const user = userEvent.setup();
    mockedSaveAction.mockResolvedValue({ success: true });
    renderForm();

    await user.type(screen.getByLabelText("Straße", { exact: false }), "Musterstraße");
    await user.type(screen.getByLabelText("Hausnummer", { exact: false }), "12a");
    await user.type(screen.getByLabelText("Postleitzahl", { exact: false }), "10115");
    await waitFor(() => expect(screen.getByLabelText("Stadt", { exact: false })).toHaveValue("Berlin"));
    await selectCountry(user, "Deutschland");

    const phoneInput = screen.getByLabelText("Telefonnummer", { exact: false });
    expect(phoneInput).not.toHaveAttribute("readonly");
    await user.type(phoneInput, "+49 30 99999999");
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    await waitFor(() => expect(mockedSaveAction).toHaveBeenCalledTimes(1));
    expect(mockedSaveAction).toHaveBeenCalledWith(
      RESUME_TOKEN_ID,
      expect.objectContaining({ contactPhone: "+49 30 99999999" }),
    );
  });

  test("an initial fallback phone supplied by the page appears pre-filled", () => {
    renderForm({
      initialValues: { ...EMPTY_INITIAL_VALUES, contactPhone: "+49 151 00000001" },
    });

    expect(screen.getByLabelText("Telefonnummer", { exact: false })).toHaveValue("+49 151 00000001");
  });

  test("country can be selected via the searchable combobox", async () => {
    const user = userEvent.setup();
    mockedSaveAction.mockResolvedValue({ success: true });
    renderForm();

    await user.type(screen.getByLabelText("Straße", { exact: false }), "Musterstraße");
    await user.type(screen.getByLabelText("Hausnummer", { exact: false }), "12a");
    await user.type(screen.getByLabelText("Postleitzahl", { exact: false }), "10115");
    await waitFor(() => expect(screen.getByLabelText("Stadt", { exact: false })).toHaveValue("Berlin"));
    // Explicitly choosing a different country must override the PLZ's
    // own auto-filled "Deutschland" guess — an explicit choice always
    // wins.
    await selectCountry(user, "Kamerun");
    await user.type(screen.getByLabelText("Telefonnummer", { exact: false }), "+49 151 23456789");
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    await waitFor(() => expect(mockedSaveAction).toHaveBeenCalledTimes(1));
    expect(mockedSaveAction).toHaveBeenCalledWith(
      RESUME_TOKEN_ID,
      expect.objectContaining({ country: "Kamerun" }),
    );
  });

  test("country is required — submitting empty shows the error", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.type(screen.getByLabelText("Straße", { exact: false }), "Musterstraße");
    await user.type(screen.getByLabelText("Hausnummer", { exact: false }), "12a");
    // An unrecognized PLZ, deliberately: a real one would auto-fill
    // country to "Deutschland" (see the auto-fill describe block below),
    // which would defeat this test's own premise of country staying
    // unset.
    await user.type(screen.getByLabelText("Postleitzahl", { exact: false }), "00000");
    await user.type(screen.getByLabelText("Stadt", { exact: false }), "Berlin");
    await user.type(screen.getByLabelText("Telefonnummer", { exact: false }), "+49 151 23456789");
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    expect(
      await screen.findByText("Bitte wählen Sie ein Land aus der Liste aus."),
    ).toBeInTheDocument();
    expect(mockedSaveAction).not.toHaveBeenCalled();
  });

  test("phone is required", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.type(screen.getByLabelText("Straße", { exact: false }), "Musterstraße");
    await user.type(screen.getByLabelText("Hausnummer", { exact: false }), "12a");
    await user.type(screen.getByLabelText("Postleitzahl", { exact: false }), "10115");
    await waitFor(() => expect(screen.getByLabelText("Stadt", { exact: false })).toHaveValue("Berlin"));
    await selectCountry(user, "Deutschland");
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    expect(
      await screen.findByText("Bitte geben Sie Ihre Telefonnummer ein."),
    ).toBeInTheDocument();
    expect(mockedSaveAction).not.toHaveBeenCalled();
  });

  test("an invalid phone shows the format error", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.type(screen.getByLabelText("Straße", { exact: false }), "Musterstraße");
    await user.type(screen.getByLabelText("Hausnummer", { exact: false }), "12a");
    await user.type(screen.getByLabelText("Postleitzahl", { exact: false }), "10115");
    await waitFor(() => expect(screen.getByLabelText("Stadt", { exact: false })).toHaveValue("Berlin"));
    await selectCountry(user, "Deutschland");
    await user.type(screen.getByLabelText("Telefonnummer", { exact: false }), "call me maybe");
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    expect(
      await screen.findByText("Bitte geben Sie eine gültige Telefonnummer ein."),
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

    await fillRequiredFields(user);
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "Bei der Verarbeitung Ihrer Anfrage ist ein Fehler aufgetreten. Bitte versuchen Sie es später erneut.",
    );
  });

  test("on success, navigates to the employment step", async () => {
    const user = userEvent.setup();
    mockedSaveAction.mockResolvedValue({ success: true });
    renderForm();

    await fillRequiredFields(user);
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    await waitFor(() =>
      expect(pushMock).toHaveBeenCalledWith(`/onboarding/${RESUME_TOKEN_ID}/employment`),
    );
  });

  test("submit button is disabled while the action is pending", async () => {
    const user = userEvent.setup();
    let resolveAction!: (value: { success: true }) => void;
    mockedSaveAction.mockImplementation(() => new Promise((resolve) => { resolveAction = resolve; }));
    renderForm();

    await fillRequiredFields(user);
    const submitButton = screen.getByRole("button", { name: "Speichern und weiter" });
    await user.click(submitButton);

    await waitFor(() => expect(submitButton).toBeDisabled());
    resolveAction({ success: true });
    await waitFor(() => expect(submitButton).not.toBeDisabled());
  });

  test("accessibility wiring: aria-invalid/aria-describedby on a validation error", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    const streetInput = await screen.findByLabelText("Straße", { exact: false });
    await waitFor(() => expect(streetInput).toHaveAttribute("aria-invalid", "true"));

    const describedBy = streetInput.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy!)).toHaveTextContent(
      "Bitte geben Sie Ihre Straße ein.",
    );
  });

  test("all current fields save correctly with a full valid submission", async () => {
    const user = userEvent.setup();
    mockedSaveAction.mockResolvedValue({ success: true });
    renderForm();

    await user.type(screen.getByLabelText("Straße", { exact: false }), "Beispielweg");
    await user.type(screen.getByLabelText("Hausnummer", { exact: false }), "5b");
    await user.type(screen.getByLabelText("Adresszusatz", { exact: false }), "Hinterhaus");
    await user.type(screen.getByLabelText("Postleitzahl", { exact: false }), "80331");
    // 80331 is a real, single-locality Munich PLZ, so Stadt (and Land)
    // are already auto-filled at this point — no manual typing needed,
    // matching how an applicant would actually experience this form.
    await waitFor(() => expect(screen.getByLabelText("Stadt", { exact: false })).toHaveValue("München"));
    await selectCountry(user, "Deutschland");
    await user.type(screen.getByLabelText("Telefonnummer", { exact: false }), "+49 89 1234567");
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    await waitFor(() => expect(mockedSaveAction).toHaveBeenCalledTimes(1));
    expect(mockedSaveAction).toHaveBeenCalledWith(RESUME_TOKEN_ID, {
      street: "Beispielweg",
      houseNumber: "5b",
      addressAddition: "Hinterhaus",
      postalCode: "80331",
      city: "München",
      country: "Deutschland",
      contactPhone: "+49 89 1234567",
    });
  });
});

describe("AddressForm — German postal code auto-fill", () => {
  test("a real single-locality PLZ auto-fills Ort once the country is Deutschland", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.type(screen.getByLabelText("Postleitzahl", { exact: false }), "67547");
    await selectCountry(user, "Deutschland");

    await waitFor(() => expect(screen.getByLabelText("Stadt", { exact: false })).toHaveValue("Worms"));
  });

  test("a nonexistent PLZ does not auto-fill anything and shows the schema's own error on submit", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.type(screen.getByLabelText("Straße", { exact: false }), "Musterstraße");
    await user.type(screen.getByLabelText("Hausnummer", { exact: false }), "12a");
    await user.type(screen.getByLabelText("Postleitzahl", { exact: false }), "00000");
    await selectCountry(user, "Deutschland");
    await user.type(screen.getByLabelText("Telefonnummer", { exact: false }), "+49 151 23456789");

    expect(screen.getByLabelText("Stadt", { exact: false })).toHaveValue("");

    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));
    expect(
      await screen.findByText("Diese Postleitzahl existiert nicht. Bitte überprüfen Sie Ihre Eingabe."),
    ).toBeInTheDocument();
    expect(mockedSaveAction).not.toHaveBeenCalled();
  });

  test("a malformed PLZ does not attempt any lookup", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.type(screen.getByLabelText("Postleitzahl", { exact: false }), "123");
    await selectCountry(user, "Deutschland");

    expect(screen.getByLabelText("Stadt", { exact: false })).toHaveValue("");
    expect(screen.queryByLabelText("Ort auswählen", { exact: false })).not.toBeInTheDocument();
  });

  test("a multi-locality PLZ shows a selection instead of guessing, and choosing one fills Ort", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.type(screen.getByLabelText("Postleitzahl", { exact: false }), "01454");
    await selectCountry(user, "Deutschland");

    const picker = await screen.findByLabelText("Ort auswählen", { exact: false });
    expect(screen.getByLabelText("Stadt", { exact: false })).toHaveValue("");

    await user.selectOptions(picker, "Radeberg");

    await waitFor(() => expect(screen.getByLabelText("Stadt", { exact: false })).toHaveValue("Radeberg"));
    expect(screen.queryByLabelText("Ort auswählen", { exact: false })).not.toBeInTheDocument();
  });

  test("a non-German country never triggers the PLZ lookup or the multi-locality picker", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.type(screen.getByLabelText("Postleitzahl", { exact: false }), "01454");
    await selectCountry(user, "Kamerun");

    expect(screen.getByLabelText("Stadt", { exact: false })).toHaveValue("");
    expect(screen.queryByLabelText("Ort auswählen", { exact: false })).not.toBeInTheDocument();
  });

  // Production regression: this is the actual bug. A real applicant
  // fills the form top-to-bottom — Postleitzahl/Stadt render *above*
  // Land — so country is still "" (its real default for a fresh
  // applicant, see address/page.tsx's own `draft?.country ?? ""`) at
  // the moment the PLZ is typed. The auto-fill must fire right then,
  // without requiring the applicant to have already picked "Deutschland"
  // first.
  test("a real PLZ auto-fills Ort immediately, before the country field has been touched at all", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.type(screen.getByLabelText("Postleitzahl", { exact: false }), "67547");

    await waitFor(() => expect(screen.getByLabelText("Stadt", { exact: false })).toHaveValue("Worms"));
  });

  // A recognized German PLZ is itself strong evidence of the country —
  // filling it in alongside Ort means the applicant doesn't have to
  // separately go pick "Deutschland" for the fields to be consistent.
  test("a real PLZ also fills in Land as Deutschland, when the applicant hasn't chosen a country yet", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.type(screen.getByLabelText("Postleitzahl", { exact: false }), "67547");

    await waitFor(() => expect(screen.getByLabelText("Land", { exact: false })).toHaveValue("🇩🇪 Deutschland"));
  });

  test("the multi-locality picker also appears before the country field has been touched", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.type(screen.getByLabelText("Postleitzahl", { exact: false }), "01454");

    const picker = await screen.findByLabelText("Ort auswählen", { exact: false });
    expect(screen.getByLabelText("Stadt", { exact: false })).toHaveValue("");

    await user.selectOptions(picker, "Radeberg");
    await waitFor(() => expect(screen.getByLabelText("Stadt", { exact: false })).toHaveValue("Radeberg"));
  });

  // An explicit non-German country choice must never be silently
  // overridden by a later, coincidentally 5-digit-numeric postal code —
  // the auto-fill only ever fills a blank country, never replaces one
  // the applicant already picked.
  test("an already-chosen non-German country is not overridden by a later PLZ entry", async () => {
    const user = userEvent.setup();
    renderForm();

    await selectCountry(user, "Kamerun");
    await user.type(screen.getByLabelText("Postleitzahl", { exact: false }), "67547");

    expect(screen.getByLabelText("Land", { exact: false })).toHaveValue("🇨🇲 Kamerun");
    expect(screen.getByLabelText("Stadt", { exact: false })).toHaveValue("");
  });

  test("an unknown PLZ fails gracefully even before the country field has been touched", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.type(screen.getByLabelText("Straße", { exact: false }), "Musterstraße");
    await user.type(screen.getByLabelText("Hausnummer", { exact: false }), "12a");
    await user.type(screen.getByLabelText("Postleitzahl", { exact: false }), "00000");
    await user.type(screen.getByLabelText("Telefonnummer", { exact: false }), "+49 151 23456789");

    expect(screen.getByLabelText("Stadt", { exact: false })).toHaveValue("");
    expect(screen.queryByLabelText("Ort auswählen", { exact: false })).not.toBeInTheDocument();

    // Land was never touched, so it's still empty — the required-field
    // error is expected here too, but that's unrelated to this test's
    // point (the unknown-PLZ error rendering safely, with no crash).
    await selectCountry(user, "Deutschland");
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));
    expect(
      await screen.findByText("Diese Postleitzahl existiert nicht. Bitte überprüfen Sie Ihre Eingabe."),
    ).toBeInTheDocument();
    expect(mockedSaveAction).not.toHaveBeenCalled();
  });
});
