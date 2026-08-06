// @vitest-environment jsdom
import { describe, expect, test, vi } from "vitest";
import { render, screen, waitFor, fireEvent, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { PersonalDataForm } from "@/components/onboarding/personal-data-form";
import { savePersonalDataAction } from "@/app/onboarding/[resumeTokenId]/personal-data/actions";
import type { PersonalDataFormValues } from "@/lib/onboarding/personal-data-schema";

vi.mock("@/app/onboarding/[resumeTokenId]/personal-data/actions", () => ({
  savePersonalDataAction: vi.fn(),
}));

const pushMock = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: pushMock, refresh: vi.fn() }),
}));

const mockedSaveAction = vi.mocked(savePersonalDataAction);

const RESUME_TOKEN_ID = "22222222-2222-4222-8222-222222222222";

const EMPTY_INITIAL_VALUES: PersonalDataFormValues = {
  firstName: "",
  lastName: "",
  dateOfBirth: "",
  placeOfBirth: "",
  countryOfBirth: "",
  nationality: "",
  gender: "",
  maritalStatus: "",
};

function renderForm(initialValues: PersonalDataFormValues = EMPTY_INITIAL_VALUES) {
  return render(
    <PersonalDataForm resumeTokenId={RESUME_TOKEN_ID} initialValues={initialValues} />,
  );
}

// Typing the full country name (e.g. "Deutschland") filters to exactly
// one option via matchesQuery's search over label/value/searchTerms —
// but the *rendered label* for nationality often differs from what was
// typed (buildNationalityOptions prefers the German demonym, e.g.
// "Deutsch" for "Deutschland" — see lib/data/countries.ts), so the
// option is selected positionally (the sole filtered result) rather
// than by re-matching the typed text against its accessible name.
async function selectNationality(user: ReturnType<typeof userEvent.setup>, countryName: string) {
  const combobox = screen.getByLabelText("Staatsangehörigkeit", { exact: false });
  await user.click(combobox);
  await user.type(combobox, countryName);
  const listbox = await screen.findByRole("listbox");
  const options = within(listbox).getAllByRole("option");
  expect(options).toHaveLength(1);
  await user.click(options[0]);
}

async function fillMinimumValidFields(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByLabelText("Vorname", { exact: false }), "Anaïs");
  await user.type(screen.getByLabelText("Nachname", { exact: false }), "Testperson");
  fireEvent.change(screen.getByLabelText("Geburtsdatum", { exact: false }), {
    target: { value: "1990-05-15" },
  });
  await selectNationality(user, "Deutschland");
}

describe("PersonalDataForm", () => {
  test("renders all active fields", () => {
    renderForm();

    expect(screen.getByLabelText("Vorname", { exact: false })).toBeInTheDocument();
    expect(screen.getByLabelText("Nachname", { exact: false })).toBeInTheDocument();
    expect(screen.getByLabelText("Geburtsdatum", { exact: false })).toBeInTheDocument();
    expect(screen.getByLabelText("Geburtsort", { exact: false })).toBeInTheDocument();
    expect(screen.getByLabelText("Geburtsland", { exact: false })).toBeInTheDocument();
    expect(screen.getByLabelText("Staatsangehörigkeit", { exact: false })).toBeInTheDocument();
    expect(screen.getByLabelText("Geschlecht", { exact: false })).toBeInTheDocument();
    expect(screen.getByLabelText("Familienstand", { exact: false })).toBeInTheDocument();
  });

  test("nationality is required — submitting empty shows the error and blocks the action", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.type(screen.getByLabelText("Vorname", { exact: false }), "Anaïs");
    await user.type(screen.getByLabelText("Nachname", { exact: false }), "Testperson");
    fireEvent.change(screen.getByLabelText("Geburtsdatum", { exact: false }), {
      target: { value: "1990-05-15" },
    });
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    expect(
      await screen.findByText("Bitte wählen Sie eine Staatsangehörigkeit aus der Liste aus."),
    ).toBeInTheDocument();
    expect(mockedSaveAction).not.toHaveBeenCalled();
  });

  test("country of birth remains optional — form submits successfully without it", async () => {
    const user = userEvent.setup();
    mockedSaveAction.mockResolvedValue({ success: true });
    renderForm();

    await fillMinimumValidFields(user);
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    await waitFor(() => expect(mockedSaveAction).toHaveBeenCalledTimes(1));
    expect(mockedSaveAction).toHaveBeenCalledWith(
      RESUME_TOKEN_ID,
      expect.objectContaining({ countryOfBirth: "" }),
    );
  });

  test("marital status offers exactly Ledig, Verheiratet, Geschieden", () => {
    renderForm();

    const select = screen.getByLabelText("Familienstand", { exact: false }) as HTMLSelectElement;
    const optionLabels = Array.from(select.options)
      .map((option) => option.textContent)
      .filter((text) => text !== "Bitte wählen");

    expect(optionLabels).toEqual(["Ledig", "Verheiratet", "Geschieden"]);
  });

  test("removed marital-status options (e.g. Verwitwet) are absent from the new choice list", () => {
    renderForm();

    const select = screen.getByLabelText("Familienstand", { exact: false }) as HTMLSelectElement;
    const optionLabels = Array.from(select.options).map((option) => option.textContent);

    expect(optionLabels).not.toContain("Verwitwet");
  });

  test("a legacy unknown stored marital-status value displays through the fallback option", () => {
    renderForm({ ...EMPTY_INITIAL_VALUES, maritalStatus: "Verwitwet" });

    const select = screen.getByLabelText("Familienstand", { exact: false }) as HTMLSelectElement;
    expect(select).toHaveValue("Verwitwet");
    expect(screen.getByText("Verwitwet (gespeicherter Wert)")).toBeInTheDocument();
  });

  test("a legacy marital-status value cannot be re-saved without selecting a valid choice", async () => {
    const user = userEvent.setup();
    renderForm({
      firstName: "Anaïs",
      lastName: "Testperson",
      dateOfBirth: "1990-05-15",
      placeOfBirth: "",
      countryOfBirth: "",
      nationality: "Deutschland",
      gender: "",
      maritalStatus: "Verwitwet",
    });

    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    expect(
      await screen.findByText("Bitte wählen Sie eine gültige Option aus."),
    ).toBeInTheDocument();
    expect(mockedSaveAction).not.toHaveBeenCalled();
  });

  test("nationality can be selected via the searchable combobox", async () => {
    const user = userEvent.setup();
    mockedSaveAction.mockResolvedValue({ success: true });
    renderForm();

    await user.type(screen.getByLabelText("Vorname", { exact: false }), "Anaïs");
    await user.type(screen.getByLabelText("Nachname", { exact: false }), "Testperson");
    fireEvent.change(screen.getByLabelText("Geburtsdatum", { exact: false }), {
      target: { value: "1990-05-15" },
    });
    await selectNationality(user, "Kamerun");
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    await waitFor(() => expect(mockedSaveAction).toHaveBeenCalledTimes(1));
    expect(mockedSaveAction).toHaveBeenCalledWith(
      RESUME_TOKEN_ID,
      expect.objectContaining({ nationality: "Kamerun" }),
    );
  });

  test("an unrecognized stored nationality is rejected when re-submitted unchanged", async () => {
    const user = userEvent.setup();
    renderForm({
      firstName: "Anaïs",
      lastName: "Testperson",
      dateOfBirth: "1990-05-15",
      placeOfBirth: "",
      countryOfBirth: "",
      nationality: "Atlantis",
      gender: "",
      maritalStatus: "",
    });

    // The combobox's closed display renders the fallback label as the
    // input's value attribute, not as page text content.
    expect(screen.getByLabelText("Staatsangehörigkeit", { exact: false })).toHaveValue(
      "Atlantis (gespeicherter Wert)",
    );

    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    expect(
      await screen.findByText("Bitte wählen Sie eine Staatsangehörigkeit aus der Liste aus."),
    ).toBeInTheDocument();
    expect(mockedSaveAction).not.toHaveBeenCalled();
  });

  test("a valid birth date is accepted", async () => {
    const user = userEvent.setup();
    mockedSaveAction.mockResolvedValue({ success: true });
    renderForm();

    await fillMinimumValidFields(user);
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    await waitFor(() => expect(mockedSaveAction).toHaveBeenCalledTimes(1));
  });

  test("an invalid calendar date (e.g. 30 February) is blocked", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.type(screen.getByLabelText("Vorname", { exact: false }), "Anaïs");
    await user.type(screen.getByLabelText("Nachname", { exact: false }), "Testperson");
    fireEvent.change(screen.getByLabelText("Geburtsdatum", { exact: false }), {
      target: { value: "2023-02-30" },
    });
    await selectNationality(user, "Deutschland");
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    expect(await screen.findByText("Bitte geben Sie ein gültiges Geburtsdatum ein.")).toBeInTheDocument();
    expect(mockedSaveAction).not.toHaveBeenCalled();
  });

  test("a future birth date is blocked", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.type(screen.getByLabelText("Vorname", { exact: false }), "Anaïs");
    await user.type(screen.getByLabelText("Nachname", { exact: false }), "Testperson");
    fireEvent.change(screen.getByLabelText("Geburtsdatum", { exact: false }), {
      target: { value: "2099-01-01" },
    });
    await selectNationality(user, "Deutschland");
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    expect(await screen.findByText("Bitte geben Sie ein gültiges Geburtsdatum ein.")).toBeInTheDocument();
    expect(mockedSaveAction).not.toHaveBeenCalled();
  });

  test("submit calls the mocked action with the expected payload shape", async () => {
    const user = userEvent.setup();
    mockedSaveAction.mockResolvedValue({ success: true });
    renderForm();

    await fillMinimumValidFields(user);
    await user.type(screen.getByLabelText("Geburtsort", { exact: false }), "Berlin");
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    await waitFor(() => expect(mockedSaveAction).toHaveBeenCalledTimes(1));
    expect(mockedSaveAction).toHaveBeenCalledWith(RESUME_TOKEN_ID, {
      firstName: "Anaïs",
      lastName: "Testperson",
      dateOfBirth: "1990-05-15",
      placeOfBirth: "Berlin",
      countryOfBirth: "",
      nationality: "Deutschland",
      gender: "",
      maritalStatus: "",
    });
  });

  test("server error handling renders with role=alert", async () => {
    const user = userEvent.setup();
    mockedSaveAction.mockResolvedValue({
      success: false,
      error: "Bei der Verarbeitung Ihrer Anfrage ist ein Fehler aufgetreten. Bitte versuchen Sie es später erneut.",
    });
    renderForm();

    await fillMinimumValidFields(user);
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "Bei der Verarbeitung Ihrer Anfrage ist ein Fehler aufgetreten. Bitte versuchen Sie es später erneut.",
    );
  });

  test("on success, navigates to the address step", async () => {
    const user = userEvent.setup();
    mockedSaveAction.mockResolvedValue({ success: true });
    renderForm();

    await fillMinimumValidFields(user);
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    await waitFor(() =>
      expect(pushMock).toHaveBeenCalledWith(`/onboarding/${RESUME_TOKEN_ID}/address`),
    );
  });

  test("saved initial values restore correctly into every field", () => {
    renderForm({
      firstName: "Erika",
      lastName: "Musterfrau",
      dateOfBirth: "1985-03-20",
      placeOfBirth: "München",
      countryOfBirth: "Deutschland",
      nationality: "Deutschland",
      gender: "Weiblich",
      maritalStatus: "Verheiratet",
    });

    expect(screen.getByLabelText("Vorname", { exact: false })).toHaveValue("Erika");
    expect(screen.getByLabelText("Nachname", { exact: false })).toHaveValue("Musterfrau");
    expect(screen.getByLabelText("Geburtsdatum", { exact: false })).toHaveValue("1985-03-20");
    expect(screen.getByLabelText("Geburtsort", { exact: false })).toHaveValue("München");
    expect(screen.getByLabelText("Geburtsland", { exact: false })).toHaveValue("🇩🇪 Deutschland");
    expect(screen.getByLabelText("Staatsangehörigkeit", { exact: false })).toHaveValue("🇩🇪 Deutsch");
    expect(screen.getByLabelText("Geschlecht", { exact: false })).toHaveValue("Weiblich");
    expect(screen.getByLabelText("Familienstand", { exact: false })).toHaveValue("Verheiratet");
  });

  test("required markers: first name, last name, birth date, and nationality are required; others are not", () => {
    renderForm();

    expect(screen.getByLabelText("Vorname", { exact: false })).toHaveAttribute("aria-required", "true");
    expect(screen.getByLabelText("Nachname", { exact: false })).toHaveAttribute("aria-required", "true");
    expect(screen.getByLabelText("Geburtsdatum", { exact: false })).toHaveAttribute("aria-required", "true");
    expect(screen.getByLabelText("Staatsangehörigkeit", { exact: false })).toHaveAttribute(
      "aria-required",
      "true",
    );
    expect(screen.getByLabelText("Geburtsort", { exact: false })).not.toHaveAttribute("aria-required");
    expect(screen.getByLabelText("Geburtsland", { exact: false })).not.toHaveAttribute("aria-required");
    expect(screen.getByLabelText("Geschlecht", { exact: false })).not.toHaveAttribute("aria-required");
    expect(screen.getByLabelText("Familienstand", { exact: false })).not.toHaveAttribute("aria-required");
  });

  test("accessibility wiring: aria-invalid/aria-describedby on a validation error", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    const firstNameInput = await screen.findByLabelText("Vorname", { exact: false });
    await waitFor(() => expect(firstNameInput).toHaveAttribute("aria-invalid", "true"));

    const describedBy = firstNameInput.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy!)).toHaveTextContent(
      "Bitte geben Sie Ihren Vornamen ein.",
    );
  });
});
