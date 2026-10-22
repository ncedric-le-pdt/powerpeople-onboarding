// @vitest-environment jsdom
import { describe, expect, test, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StaffSectionForm } from "@/components/staff-edit/section-form";
import type { StaffFormValues } from "@/lib/staff-edit/section-schemas";

const EMPLOYMENT: StaffFormValues = {
  currentStatus: "employed",
  otherCurrentStatus: "",
  desiredStartDate: "",
  hasSecondaryEmployment: "no",
  secondaryEmploymentType: "",
  secondaryEmploymentOther: "",
  secondaryEmployerName: "",
  apprenticeshipCompanyName: "",
  currentEmployerName: "Beispiel GmbH",
  currentEmploymentType: "full_time",
  hadTempAgencyEmployment18m: "no",
  priorAgencyEmployerName: "",
  priorAgencyFrom: "",
  priorAgencyTo: "",
  priorAgencyClientName: "",
  hadShortTermEmploymentThisYear: "no",
  shortTermEmploymentDays: "",
};

function renderForm(props: Partial<React.ComponentProps<typeof StaffSectionForm>> = {}) {
  const onSubmit = vi.fn();
  const onCancel = vi.fn();
  render(
    <StaffSectionForm
      section="employment"
      title="Beschäftigung"
      initialValues={EMPLOYMENT}
      isSaving={false}
      fieldErrors={{}}
      formError={null}
      onSubmit={onSubmit}
      onCancel={onCancel}
      {...props}
    />,
  );
  return { onSubmit, onCancel };
}

describe("StaffSectionForm", () => {
  test("shows only the employment fields that apply to the current answers", async () => {
    const user = userEvent.setup();
    renderForm();

    expect(screen.getByLabelText(/^Arbeitgeber \*$/)).toBeInTheDocument();
    expect(screen.getByLabelText(/Beschäftigungsumfang/)).toBeInTheDocument();
    expect(screen.queryByLabelText(/Sonstiger Status/)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/Ausbildungsbetrieb$/)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/Art der Nebenbeschäftigung/)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/Tage kurzfristiger/)).not.toBeInTheDocument();

    await user.selectOptions(screen.getByLabelText(/Aktueller Status/), "other");
    expect(screen.getByLabelText(/Sonstiger Status/)).toBeInTheDocument();
    expect(screen.queryByLabelText(/Beschäftigungsumfang/)).not.toBeInTheDocument();

    await user.selectOptions(screen.getByLabelText(/^Aktuelle Nebenbeschäftigung/), "yes");
    expect(screen.getByLabelText(/Art der Nebenbeschäftigung/)).toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText(/Art der Nebenbeschäftigung/), "mini_job");
    expect(screen.getByLabelText(/Arbeitgeber \/ Ausbildungsbetrieb \(Nebenbeschäftigung\)/)).toBeInTheDocument();

    await user.selectOptions(screen.getByLabelText(/Vorbeschäftigung über Personaldienstleister/), "yes");
    expect(screen.getByLabelText(/Kunde \/ Einsatzbetrieb/)).toBeInTheDocument();

    await user.selectOptions(screen.getByLabelText(/^Kurzfristige Beschäftigung/), "yes");
    expect(screen.getByLabelText(/Tage kurzfristiger/)).toBeInTheDocument();
  });

  test("submits the whole section as entered", async () => {
    const user = userEvent.setup();
    const { onSubmit } = renderForm();

    const employer = screen.getByLabelText(/^Arbeitgeber \*$/);
    await user.clear(employer);
    await user.type(employer, "Neue GmbH");
    await user.click(screen.getByRole("button", { name: "Speichern" }));

    expect(onSubmit).toHaveBeenCalledWith({ ...EMPLOYMENT, currentEmployerName: "Neue GmbH" });
  });

  test("shows field errors and a general error, with Speichern disabled while saving", () => {
    renderForm({
      fieldErrors: { currentEmployerName: "Bitte geben Sie den Namen Ihres Arbeitgebers ein.", _form: "Bitte überprüfen Sie diese Angabe." },
      isSaving: true,
    });

    expect(screen.getByText("Bitte geben Sie den Namen Ihres Arbeitgebers ein.")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Bitte überprüfen Sie diese Angabe.");
    expect(screen.getByRole("button", { name: "Speichern…" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Abbrechen" })).toBeDisabled();
  });

  test("a retired stored option stays visible as a labelled fallback instead of vanishing", () => {
    render(
      <StaffSectionForm
        section="personal"
        title="Persönliche Daten"
        initialValues={{
          salutation: "Herr", firstName: "A", lastName: "B", dateOfBirth: "1990-01-01", placeOfBirth: "X",
          countryOfBirth: "Deutschland", gender: "Männlich", maritalStatus: "Geschieden",
        }}
        isSaving={false}
        fieldErrors={{}}
        formError={null}
        onSubmit={vi.fn()}
        onCancel={vi.fn()}
      />,
    );

    expect(screen.getByRole("option", { name: "Geschieden (gespeicherter Wert)" })).toBeInTheDocument();
  });

  test("the personal form offers no nationality, branch or e-mail field", () => {
    render(
      <StaffSectionForm
        section="personal"
        title="Persönliche Daten"
        initialValues={{
          salutation: "Herr", firstName: "A", lastName: "B", dateOfBirth: "1990-01-01", placeOfBirth: "X",
          countryOfBirth: "Deutschland", gender: "Männlich", maritalStatus: "Ledig",
        }}
        isSaving={false}
        fieldErrors={{}}
        formError={null}
        onSubmit={vi.fn()}
        onCancel={vi.fn()}
      />,
    );

    expect(screen.queryByLabelText(/Staatsangehörigkeit/)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/Standort/)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/E-Mail/)).not.toBeInTheDocument();
  });

  test("the bank form shows the current IBAN in the field (Office sees what it corrects)", () => {
    render(
      <StaffSectionForm
        section="bank"
        title="Bank"
        initialValues={{ accountHolder: "Max Mustermann", iban: "DE89370400440532013000" }}
        isSaving={false}
        fieldErrors={{}}
        formError={null}
        onSubmit={vi.fn()}
        onCancel={vi.fn()}
      />,
    );

    expect(screen.getByLabelText(/IBAN/)).toHaveValue("DE89370400440532013000");
  });
});
