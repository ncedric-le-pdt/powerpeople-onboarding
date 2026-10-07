// @vitest-environment jsdom
import { describe, expect, test, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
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
  salutation: "",
  gender: "",
  maritalStatus: "",
  branch: "Mannheim",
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
// Shared by both nationality and countryOfBirth — both are the same
// SearchableCombobox component.
async function selectFromCombobox(
  user: ReturnType<typeof userEvent.setup>,
  labelText: string,
  typedText: string,
) {
  const combobox = screen.getByLabelText(labelText, { exact: false });
  await user.click(combobox);
  await user.type(combobox, typedText);
  const listbox = await screen.findByRole("listbox");
  const options = within(listbox).getAllByRole("option");
  expect(options).toHaveLength(1);
  await user.click(options[0]);
}

// Geburtsdatum is a fieldset (role="group", named by its own <legend>)
// containing three independently labeled segments — see
// date-of-birth-input.tsx for why this replaced a single native
// <input type="date">.
function dateOfBirthGroup() {
  return screen.getByRole("group", { name: "Geburtsdatum" });
}

async function fillDateOfBirth(
  user: ReturnType<typeof userEvent.setup>,
  day: string,
  month: string,
  year: string,
) {
  const group = dateOfBirthGroup();
  await user.selectOptions(within(group).getByLabelText("Tag"), day);
  await user.selectOptions(within(group).getByLabelText("Monat"), month);
  await user.type(within(group).getByLabelText("Jahr"), year);
}

async function fillMinimumValidFields(user: ReturnType<typeof userEvent.setup>) {
  await user.selectOptions(screen.getByLabelText("Anrede", { exact: false }), "Herr");
  await user.type(screen.getByLabelText("Vorname", { exact: false }), "Anaïs");
  await user.type(screen.getByLabelText("Nachname", { exact: false }), "Testperson");
  await fillDateOfBirth(user, "15", "05", "1990");
  await selectFromCombobox(user, "Staatsangehörigkeit", "Deutschland");
}

// Every field on this step is required (Mannheim pilot ticket) — this
// fills all of them, for tests whose point is something other than a
// specific missing-field error.
async function fillAllRequiredFields(user: ReturnType<typeof userEvent.setup>) {
  await fillMinimumValidFields(user);
  await user.type(screen.getByLabelText("Geburtsort", { exact: false }), "Berlin");
  await selectFromCombobox(user, "Geburtsland", "Deutschland");
  await user.selectOptions(screen.getByLabelText("Geschlecht", { exact: false }), "Männlich");
  await user.selectOptions(screen.getByLabelText("Familienstand", { exact: false }), "Ledig");
}

describe("PersonalDataForm", () => {
  test("renders all active fields", () => {
    renderForm();

    expect(screen.getByLabelText("Anrede", { exact: false })).toBeInTheDocument();
    expect(screen.getByLabelText("Vorname", { exact: false })).toBeInTheDocument();
    expect(screen.getByLabelText("Nachname", { exact: false })).toBeInTheDocument();
    expect(dateOfBirthGroup()).toBeInTheDocument();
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
    await fillDateOfBirth(user, "15", "05", "1990");
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    expect(
      await screen.findByText("Bitte wählen Sie eine Staatsangehörigkeit aus der Liste aus."),
    ).toBeInTheDocument();
    expect(mockedSaveAction).not.toHaveBeenCalled();
  });

  // Mannheim pilot ticket: countryOfBirth, gender, maritalStatus, and
  // placeOfBirth are all now required — one test per field, each
  // leaving only that one field empty (Geschlecht and Familienstand
  // share the exact same error message text, so leaving both empty at
  // once would make findByText ambiguous), is enough to prove the
  // wiring (personal-data-schema.test.ts already exhaustively covers
  // the schema-level requiredness for every field).
  test("Geburtsort is required — submitting without it shows the error and blocks the action", async () => {
    const user = userEvent.setup();
    renderForm();

    await fillMinimumValidFields(user);
    await selectFromCombobox(user, "Geburtsland", "Deutschland");
    await user.selectOptions(screen.getByLabelText("Geschlecht", { exact: false }), "Männlich");
    await user.selectOptions(screen.getByLabelText("Familienstand", { exact: false }), "Ledig");
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    expect(await screen.findByText("Bitte geben Sie Ihren Geburtsort ein.")).toBeInTheDocument();
    expect(mockedSaveAction).not.toHaveBeenCalled();
  });

  test("Geburtsland is required — submitting without it shows the error and blocks the action", async () => {
    const user = userEvent.setup();
    renderForm();

    await fillMinimumValidFields(user);
    await user.type(screen.getByLabelText("Geburtsort", { exact: false }), "Berlin");
    await user.selectOptions(screen.getByLabelText("Geschlecht", { exact: false }), "Männlich");
    await user.selectOptions(screen.getByLabelText("Familienstand", { exact: false }), "Ledig");
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    expect(await screen.findByText("Bitte wählen Sie ein Land aus der Liste aus.")).toBeInTheDocument();
    expect(mockedSaveAction).not.toHaveBeenCalled();
  });

  test("Geschlecht is required — submitting without it shows the error and blocks the action", async () => {
    const user = userEvent.setup();
    renderForm();

    await fillMinimumValidFields(user);
    await user.type(screen.getByLabelText("Geburtsort", { exact: false }), "Berlin");
    await selectFromCombobox(user, "Geburtsland", "Deutschland");
    await user.selectOptions(screen.getByLabelText("Familienstand", { exact: false }), "Ledig");
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    expect(await screen.findByText("Bitte wählen Sie eine gültige Option aus.")).toBeInTheDocument();
    expect(mockedSaveAction).not.toHaveBeenCalled();
  });

  test("Familienstand is required — submitting without it shows the error and blocks the action", async () => {
    const user = userEvent.setup();
    renderForm();

    await fillMinimumValidFields(user);
    await user.type(screen.getByLabelText("Geburtsort", { exact: false }), "Berlin");
    await selectFromCombobox(user, "Geburtsland", "Deutschland");
    await user.selectOptions(screen.getByLabelText("Geschlecht", { exact: false }), "Männlich");
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    expect(await screen.findByText("Bitte wählen Sie eine gültige Option aus.")).toBeInTheDocument();
    expect(mockedSaveAction).not.toHaveBeenCalled();
  });

  test("submitting with every field filled succeeds", async () => {
    const user = userEvent.setup();
    mockedSaveAction.mockResolvedValue({ success: true });
    renderForm();

    await fillAllRequiredFields(user);
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    await waitFor(() => expect(mockedSaveAction).toHaveBeenCalledTimes(1));
  });

  test("marital status offers exactly Ledig / Sonstiges and Verheiratet — Geschieden is gone", () => {
    renderForm();

    const select = screen.getByLabelText("Familienstand", { exact: false }) as HTMLSelectElement;
    const optionLabels = Array.from(select.options)
      .map((option) => option.textContent)
      .filter((text) => text !== "Bitte wählen");

    expect(optionLabels).toEqual(["Ledig / Sonstiges", "Verheiratet"]);
    expect(optionLabels).not.toContain("Geschieden");
  });

  test("the Ledig / Sonstiges option still carries the canonical stored value Ledig", () => {
    renderForm();

    const select = screen.getByLabelText("Familienstand", { exact: false }) as HTMLSelectElement;
    const option = Array.from(select.options).find((o) => o.textContent === "Ledig / Sonstiges");
    expect(option?.value).toBe("Ledig");
  });

  test("selecting Ledig / Sonstiges saves the canonical value Ledig", async () => {
    const user = userEvent.setup();
    mockedSaveAction.mockResolvedValue({ success: true });
    renderForm();

    await fillAllRequiredFields(user);
    await user.selectOptions(screen.getByLabelText("Familienstand", { exact: false }), "Ledig / Sonstiges");
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    await waitFor(() => expect(mockedSaveAction).toHaveBeenCalledTimes(1));
    expect(mockedSaveAction).toHaveBeenCalledWith(
      RESUME_TOKEN_ID,
      expect.objectContaining({ maritalStatus: "Ledig" }),
    );
  });

  test("a historical stored Geschieden is shown as 'bitte neu auswählen' and cannot be re-saved unchanged", async () => {
    const user = userEvent.setup();
    renderForm({
      firstName: "Anaïs",
      lastName: "Testperson",
      dateOfBirth: "1990-05-15",
      placeOfBirth: "Berlin",
      countryOfBirth: "Deutschland",
      nationality: "Deutschland",
      salutation: "Herr",
      gender: "Männlich",
      maritalStatus: "Geschieden",
      branch: "Mannheim",
    });

    const select = screen.getByLabelText("Familienstand", { exact: false }) as HTMLSelectElement;
    expect(select).toHaveValue("Geschieden");
    expect(screen.getByText("Geschieden (bitte neu auswählen)")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));
    expect(
      await screen.findByText("Bitte wählen Sie eine gültige Option aus."),
    ).toBeInTheDocument();
    expect(mockedSaveAction).not.toHaveBeenCalled();

    // Once a currently offered choice is picked, the save goes through.
    mockedSaveAction.mockResolvedValue({ success: true });
    await user.selectOptions(select, "Verheiratet");
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));
    await waitFor(() => expect(mockedSaveAction).toHaveBeenCalledTimes(1));
    expect(mockedSaveAction).toHaveBeenCalledWith(
      RESUME_TOKEN_ID,
      expect.objectContaining({ maritalStatus: "Verheiratet" }),
    );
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
      placeOfBirth: "Berlin",
      countryOfBirth: "Deutschland",
      nationality: "Deutschland",
      salutation: "Herr",
      gender: "Männlich",
      maritalStatus: "Verwitwet",
      branch: "Mannheim",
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

    await user.selectOptions(screen.getByLabelText("Anrede", { exact: false }), "Herr");
    await user.type(screen.getByLabelText("Vorname", { exact: false }), "Anaïs");
    await user.type(screen.getByLabelText("Nachname", { exact: false }), "Testperson");
    await fillDateOfBirth(user, "15", "05", "1990");
    await user.type(screen.getByLabelText("Geburtsort", { exact: false }), "Berlin");
    await selectFromCombobox(user, "Geburtsland", "Kamerun");
    await selectFromCombobox(user, "Staatsangehörigkeit", "Kamerun");
    await user.selectOptions(screen.getByLabelText("Geschlecht", { exact: false }), "Männlich");
    await user.selectOptions(screen.getByLabelText("Familienstand", { exact: false }), "Ledig");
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
      placeOfBirth: "Berlin",
      countryOfBirth: "Deutschland",
      nationality: "Atlantis",
      salutation: "Herr",
      gender: "Männlich",
      maritalStatus: "Ledig",
      branch: "Mannheim",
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

    await fillAllRequiredFields(user);
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    await waitFor(() => expect(mockedSaveAction).toHaveBeenCalledTimes(1));
  });

  test("an invalid calendar date (e.g. 30 February) is blocked", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.type(screen.getByLabelText("Vorname", { exact: false }), "Anaïs");
    await user.type(screen.getByLabelText("Nachname", { exact: false }), "Testperson");
    await fillDateOfBirth(user, "30", "02", "2023");
    await selectFromCombobox(user, "Staatsangehörigkeit", "Deutschland");
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    expect(await screen.findByText("Bitte geben Sie ein gültiges Geburtsdatum ein.")).toBeInTheDocument();
    expect(mockedSaveAction).not.toHaveBeenCalled();
  });

  test("a future birth date is blocked", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.type(screen.getByLabelText("Vorname", { exact: false }), "Anaïs");
    await user.type(screen.getByLabelText("Nachname", { exact: false }), "Testperson");
    await fillDateOfBirth(user, "01", "01", "2099");
    await selectFromCombobox(user, "Staatsangehörigkeit", "Deutschland");
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    expect(await screen.findByText("Bitte geben Sie ein gültiges Geburtsdatum ein.")).toBeInTheDocument();
    expect(mockedSaveAction).not.toHaveBeenCalled();
  });

  // Regression test: typing a year like "2008" digit by digit must
  // never wipe an already-selected day/month — the exact production bug
  // this component replaced the native <input type="date"> to fix.
  test("typing a year does not reset an already-selected day or month", async () => {
    const user = userEvent.setup();
    renderForm();

    const group = dateOfBirthGroup();
    await user.selectOptions(within(group).getByLabelText("Tag"), "15");
    await user.selectOptions(within(group).getByLabelText("Monat"), "05");

    const yearInput = within(group).getByLabelText("Jahr");
    await user.type(yearInput, "2008");

    expect(within(group).getByLabelText("Tag")).toHaveValue("15");
    expect(within(group).getByLabelText("Monat")).toHaveValue("05");
    expect(yearInput).toHaveValue("2008");
  });

  test("the year field only accepts digits, up to 4", async () => {
    const user = userEvent.setup();
    renderForm();

    const yearInput = within(dateOfBirthGroup()).getByLabelText("Jahr");
    await user.type(yearInput, "19a8b5!!!!!");

    expect(yearInput).toHaveValue("1985");
  });

  test("submit calls the mocked action with the expected payload shape", async () => {
    const user = userEvent.setup();
    mockedSaveAction.mockResolvedValue({ success: true });
    renderForm();

    await fillAllRequiredFields(user);
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    await waitFor(() => expect(mockedSaveAction).toHaveBeenCalledTimes(1));
    expect(mockedSaveAction).toHaveBeenCalledWith(RESUME_TOKEN_ID, {
      firstName: "Anaïs",
      lastName: "Testperson",
      dateOfBirth: "1990-05-15",
      placeOfBirth: "Berlin",
      countryOfBirth: "Deutschland",
      nationality: "Deutschland",
      salutation: "Herr",
      gender: "Männlich",
      maritalStatus: "Ledig",
      branch: "Mannheim",
    });
  });

  test("server error handling renders with role=alert", async () => {
    const user = userEvent.setup();
    mockedSaveAction.mockResolvedValue({
      success: false,
      error: "Bei der Verarbeitung Ihrer Anfrage ist ein Fehler aufgetreten. Bitte versuchen Sie es später erneut.",
    });
    renderForm();

    await fillAllRequiredFields(user);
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

    await fillAllRequiredFields(user);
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
      salutation: "Frau",
      gender: "Weiblich",
      maritalStatus: "Verheiratet",
      branch: "Mannheim",
    });

    expect(screen.getByLabelText("Vorname", { exact: false })).toHaveValue("Erika");
    expect(screen.getByLabelText("Nachname", { exact: false })).toHaveValue("Musterfrau");
    const group = dateOfBirthGroup();
    expect(within(group).getByLabelText("Tag")).toHaveValue("20");
    expect(within(group).getByLabelText("Monat")).toHaveValue("03");
    expect(within(group).getByLabelText("Jahr")).toHaveValue("1985");
    expect(screen.getByLabelText("Geburtsort", { exact: false })).toHaveValue("München");
    expect(screen.getByLabelText("Geburtsland", { exact: false })).toHaveValue("🇩🇪 Deutschland");
    expect(screen.getByLabelText("Staatsangehörigkeit", { exact: false })).toHaveValue("🇩🇪 Deutsch");
    expect(screen.getByLabelText("Anrede", { exact: false })).toHaveValue("Frau");
    expect(screen.getByLabelText("Geschlecht", { exact: false })).toHaveValue("Weiblich");
    expect(screen.getByLabelText("Familienstand", { exact: false })).toHaveValue("Verheiratet");
  });

  // Ticket #79 — Anrede (Herr/Frau).
  test("Anrede offers exactly Herr and Frau", () => {
    renderForm();

    const select = screen.getByLabelText("Anrede", { exact: false }) as HTMLSelectElement;
    const labels = Array.from(select.options)
      .filter((option) => option.value !== "")
      .map((option) => option.value);
    expect(labels).toEqual(["Herr", "Frau"]);
  });

  test("Anrede is required — submitting without it shows the error and blocks the action", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.type(screen.getByLabelText("Vorname", { exact: false }), "Anaïs");
    await user.type(screen.getByLabelText("Nachname", { exact: false }), "Testperson");
    await fillDateOfBirth(user, "15", "05", "1990");
    await selectFromCombobox(user, "Staatsangehörigkeit", "Deutschland");
    await user.type(screen.getByLabelText("Geburtsort", { exact: false }), "Berlin");
    await selectFromCombobox(user, "Geburtsland", "Deutschland");
    await user.selectOptions(screen.getByLabelText("Geschlecht", { exact: false }), "Männlich");
    await user.selectOptions(screen.getByLabelText("Familienstand", { exact: false }), "Ledig");
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    expect(await screen.findByText("Bitte wählen Sie eine Anrede aus.")).toBeInTheDocument();
    expect(mockedSaveAction).not.toHaveBeenCalled();
  });

  test.each(["Herr", "Frau"])("Anrede %s is submitted to the save action", async (value) => {
    const user = userEvent.setup();
    mockedSaveAction.mockResolvedValue({ success: true });
    renderForm();

    await fillAllRequiredFields(user);
    await user.selectOptions(screen.getByLabelText("Anrede", { exact: false }), value);
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    await waitFor(() => expect(mockedSaveAction).toHaveBeenCalledTimes(1));
    expect(mockedSaveAction).toHaveBeenCalledWith(
      RESUME_TOKEN_ID,
      expect.objectContaining({ salutation: value }),
    );
  });

  test("required markers: every field on this step is required", () => {
    renderForm();

    expect(screen.getByLabelText("Anrede", { exact: false })).toHaveAttribute("aria-required", "true");
    expect(screen.getByLabelText("Vorname", { exact: false })).toHaveAttribute("aria-required", "true");
    expect(screen.getByLabelText("Nachname", { exact: false })).toHaveAttribute("aria-required", "true");
    const group = dateOfBirthGroup();
    expect(within(group).getByLabelText("Tag")).toHaveAttribute("aria-required", "true");
    expect(within(group).getByLabelText("Monat")).toHaveAttribute("aria-required", "true");
    expect(within(group).getByLabelText("Jahr")).toHaveAttribute("aria-required", "true");
    expect(screen.getByLabelText("Geburtsort", { exact: false })).toHaveAttribute("aria-required", "true");
    expect(screen.getByLabelText("Geburtsland", { exact: false })).toHaveAttribute("aria-required", "true");
    expect(screen.getByLabelText("Staatsangehörigkeit", { exact: false })).toHaveAttribute(
      "aria-required",
      "true",
    );
    expect(screen.getByLabelText("Geschlecht", { exact: false })).toHaveAttribute("aria-required", "true");
    expect(screen.getByLabelText("Familienstand", { exact: false })).toHaveAttribute(
      "aria-required",
      "true",
    );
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
