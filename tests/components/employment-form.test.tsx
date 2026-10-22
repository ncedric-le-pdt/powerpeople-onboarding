// @vitest-environment jsdom
import { describe, expect, test, vi } from "vitest";
import { SECONDARY_QUESTION_VERSION } from "@/lib/onboarding/employment-options";
import { render, screen, waitFor, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { EmploymentForm } from "@/components/onboarding/employment-form";
import {
  saveEmploymentAction,
  persistEmploymentCurrentStatusAction,
} from "@/app/onboarding/[resumeTokenId]/employment/actions";
import type { EmploymentFormValues } from "@/lib/onboarding/employment-schema";
import type { DocumentRequirementRecord } from "@/lib/applicants/document-service";

vi.mock("@/app/onboarding/[resumeTokenId]/employment/actions", () => ({
  saveEmploymentAction: vi.fn(),
  persistEmploymentCurrentStatusAction: vi.fn(),
}));

const pushMock = vi.fn();
const refreshMock = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: pushMock, refresh: refreshMock }),
}));

// Isolates EmploymentForm from DocumentUploadRow's own upload machinery
// (Server Actions, XHR, Storage) per the ticket's explicit suggestion —
// only the props EmploymentForm passes to it matter here.
vi.mock("@/components/onboarding/document-upload-row", () => ({
  DocumentUploadRow: (props: { requirement: DocumentRequirementRecord; readOnly: boolean }) => (
    <div
      data-testid="document-upload-row"
      data-requirement-type={props.requirement.documentType}
      data-read-only={String(props.readOnly)}
    />
  ),
}));

const mockedSaveAction = vi.mocked(saveEmploymentAction);
const mockedPersistCurrentStatusAction = vi.mocked(persistEmploymentCurrentStatusAction);

const RESUME_TOKEN_ID = "44444444-4444-4444-8444-444444444444";

const EMPTY_INITIAL_VALUES: EmploymentFormValues = {
  currentStatus: "",
  otherCurrentStatus: "",
  desiredStartDate: "",
  hasSecondaryEmployment: "",
  secondaryEmploymentType: "",
  secondaryEmploymentOther: "",
  secondaryEmployerName: "",
  apprenticeshipCompanyName: "",
  currentEmployerName: "",
  currentEmploymentType: "",
  hadTempAgencyEmployment18m: "",
  priorAgencyEmployerName: "",
  priorAgencyFrom: "",
  priorAgencyTo: "",
  priorAgencyClientName: "",
  hadShortTermEmploymentThisYear: "",
  shortTermEmploymentDays: "",
};

// Pinned server-side Berlin date context (T2).
const DATE_CONTEXT = { today: "2026-08-06", year: 2026 };

function schoolCertificateRequirement(
  overrides: Partial<DocumentRequirementRecord> = {},
): DocumentRequirementRecord {
  return {
    id: "req-school-1",
    documentType: "school_certificate",
    isRequired: false,
    reason: null,
    dueAt: null,
    satisfiedAt: null,
    maxFiles: 1,
    openForPostSubmissionReupload: false,
    ...overrides,
  };
}

function renderForm(
  overrides: Partial<{
    initialValues: EmploymentFormValues;
    certificateRequirement: DocumentRequirementRecord | null;
    certificateLoadFailed: boolean;
    certificateReadOnly: boolean;
    dateContext: { today: string; year: number };
    shortTermAnswerStale: boolean;
    secondaryReconfirmationNeeded: boolean;
    priorAgencyOutsideWindow: boolean;
  }> = {},
) {
  return render(
    <EmploymentForm
      resumeTokenId={RESUME_TOKEN_ID}
      initialValues={overrides.initialValues ?? EMPTY_INITIAL_VALUES}
      dateContext={overrides.dateContext ?? DATE_CONTEXT}
      shortTermAnswerStale={overrides.shortTermAnswerStale ?? false}
      secondaryReconfirmationNeeded={overrides.secondaryReconfirmationNeeded ?? false}
      priorAgencyOutsideWindow={overrides.priorAgencyOutsideWindow ?? false}
      certificateRequirement={overrides.certificateRequirement ?? null}
      certificateDocuments={[]}
      certificateLoadFailed={overrides.certificateLoadFailed ?? false}
      certificateReadOnly={overrides.certificateReadOnly ?? false}
    />,
  );
}

const SECONDARY_EMPLOYER_LABEL = /^Name des Arbeitgebers \/ Ausbildungsbetriebs\s*\*?$/;

function secondaryTypeSelect() {
  return screen.getByLabelText("Art der bestehenden Beschäftigung", { exact: false });
}

function currentStatusSelect() {
  return screen.getByLabelText("Aktueller Status", { exact: false });
}

function secondaryEmploymentSelect() {
  return screen.getByLabelText(/Üben Sie aktuell eine Nebenbeschäftigung aus/);
}

function agencySelect() {
  return screen.getByLabelText(/Personaldienstleistungsunternehmen \(Zeitarbeit\) beschäftigt/);
}

function shortTermSelect(year = DATE_CONTEXT.year) {
  // Anchored: the days question ("Wie viele Tage waren Sie im Jahr … bereits kurzfristig
  // beschäftigt?") contains this wording as a substring.
  return screen.getByLabelText(new RegExp(`^Waren Sie im Jahr ${year} bereits kurzfristig beschäftigt\\?`));
}

// T2: answers the questions every applicant must now answer (Hauptbeschäftigung
// employer/Beschäftigungsumfang when shown, Vorbeschäftigung "Nein",
// Kurzfristige Beschäftigung "Nein"), so the pre-T2 tests below keep
// exercising exactly what they did before.
async function answerT2Questions(
  user: ReturnType<typeof userEvent.setup>,
  { secondaryEmployer = true }: { secondaryEmployer?: boolean } = {},
) {
  const secondary = screen.queryByLabelText(SECONDARY_EMPLOYER_LABEL);
  if (secondaryEmployer && secondary && (secondary as HTMLInputElement).value === "") {
    await user.type(secondary, "Nebenjob GmbH");
  }
  const employer = screen.queryByLabelText(/^Name des Arbeitgebers\s*\*?$/);
  if (employer && (employer as HTMLInputElement).value === "") {
    await user.type(employer, "Beispiel GmbH");
  }
  const scope = screen.queryByLabelText("Beschäftigungsumfang", { exact: false });
  if (scope && (scope as HTMLSelectElement).value === "") {
    await user.selectOptions(scope, "Vollzeit");
  }
  await user.selectOptions(agencySelect(), "Nein");
  await user.selectOptions(shortTermSelect(), "Nein");
}

describe("EmploymentForm — current status and its conditional fields", () => {
  test("current status is required", async () => {
    const user = userEvent.setup();
    renderForm();

    await answerT2Questions(user);
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    expect(
      await screen.findByText("Bitte wählen Sie Ihren aktuellen Status aus."),
    ).toBeInTheDocument();
    expect(mockedSaveAction).not.toHaveBeenCalled();
  });

  test.each([
    ["employed", "Hauptbeschäftigung"],
    ["job_seeking", "Arbeitssuchend"],
    ["school_student", "Schüler/in"],
    ["university_student", "Student/in"],
  ])("accepts currentStatus=%s without any extra required field", async (_value, label) => {
    const user = userEvent.setup();
    mockedSaveAction.mockResolvedValue({ success: true });
    renderForm();

    await user.selectOptions(currentStatusSelect(), label);
    await user.selectOptions(secondaryEmploymentSelect(), "Nein");
    await answerT2Questions(user);
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    await waitFor(() => expect(mockedSaveAction).toHaveBeenCalledTimes(1));
  });

  test("currentStatus=other reveals and requires 'Sonstiger Status'", async () => {
    const user = userEvent.setup();
    renderForm();

    expect(screen.queryByLabelText("Sonstiger Status", { exact: false })).not.toBeInTheDocument();

    await user.selectOptions(currentStatusSelect(), "Sonstiges");
    expect(screen.getByLabelText("Sonstiger Status", { exact: false })).toBeInTheDocument();

    await user.selectOptions(secondaryEmploymentSelect(), "Nein");
    await answerT2Questions(user);
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    expect(await screen.findByText("Bitte beschreiben Sie Ihren aktuellen Status.")).toBeInTheDocument();
    expect(mockedSaveAction).not.toHaveBeenCalled();
  });

  test("apprentice reveals and requires the company name", async () => {
    const user = userEvent.setup();
    renderForm();

    expect(
      screen.queryByLabelText("Name des Ausbildungsbetriebs", { exact: false }),
    ).not.toBeInTheDocument();

    await user.selectOptions(currentStatusSelect(), "Auszubildende/r");
    expect(screen.getByLabelText("Name des Ausbildungsbetriebs", { exact: false })).toBeInTheDocument();

    await user.selectOptions(secondaryEmploymentSelect(), "Nein");
    await answerT2Questions(user);
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    expect(
      await screen.findByText("Bitte geben Sie den Namen des Ausbildungsbetriebs ein."),
    ).toBeInTheDocument();
    expect(mockedSaveAction).not.toHaveBeenCalled();
  });

  test("switching away from 'other' hides and clears the stored explanation", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.selectOptions(currentStatusSelect(), "Sonstiges");
    await user.type(screen.getByLabelText("Sonstiger Status", { exact: false }), "Praktikant");

    await user.selectOptions(currentStatusSelect(), "Hauptbeschäftigung");
    expect(screen.queryByLabelText("Sonstiger Status", { exact: false })).not.toBeInTheDocument();

    // Switch back to "other" — the previously typed value must be gone,
    // proving it was cleared, not merely hidden.
    await user.selectOptions(currentStatusSelect(), "Sonstiges");
    expect(screen.getByLabelText("Sonstiger Status", { exact: false })).toHaveValue("");
  });

  test("switching away from 'apprentice' hides and clears the stored company name", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.selectOptions(currentStatusSelect(), "Auszubildende/r");
    await user.type(
      screen.getByLabelText("Name des Ausbildungsbetriebs", { exact: false }),
      "Acme GmbH",
    );

    await user.selectOptions(currentStatusSelect(), "Hauptbeschäftigung");
    expect(
      screen.queryByLabelText("Name des Ausbildungsbetriebs", { exact: false }),
    ).not.toBeInTheDocument();

    await user.selectOptions(currentStatusSelect(), "Auszubildende/r");
    expect(screen.getByLabelText("Name des Ausbildungsbetriebs", { exact: false })).toHaveValue("");
  });

  test("desired start date is optional", async () => {
    const user = userEvent.setup();
    mockedSaveAction.mockResolvedValue({ success: true });
    renderForm();

    await user.selectOptions(currentStatusSelect(), "Hauptbeschäftigung");
    await user.selectOptions(secondaryEmploymentSelect(), "Nein");
    await answerT2Questions(user);
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    await waitFor(() => expect(mockedSaveAction).toHaveBeenCalledTimes(1));
    expect(mockedSaveAction).toHaveBeenCalledWith(
      RESUME_TOKEN_ID,
      expect.objectContaining({ desiredStartDate: "" }),
      DATE_CONTEXT.year,
      SECONDARY_QUESTION_VERSION,
    );
  });

  test("a past desired start date is rejected", async () => {
    const user = userEvent.setup();
    renderForm();

    fireEvent.change(screen.getByLabelText("Frühestmöglicher Eintrittstermin", { exact: false }), {
      target: { value: "2020-01-01" },
    });
    await answerT2Questions(user);
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    expect(
      await screen.findByText("Der Eintrittstermin darf nicht in der Vergangenheit liegen."),
    ).toBeInTheDocument();
    expect(mockedSaveAction).not.toHaveBeenCalled();
  });
});

describe("EmploymentForm — secondary employment", () => {
  test("the secondary-employment answer is required", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.selectOptions(currentStatusSelect(), "Hauptbeschäftigung");
    await answerT2Questions(user);
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    expect(
      await screen.findByText(
        "Bitte geben Sie an, ob Sie aktuell eine Nebenbeschäftigung ausüben.",
      ),
    ).toBeInTheDocument();
    expect(mockedSaveAction).not.toHaveBeenCalled();
  });

  test("'Nein' hides the dependent employment-type field", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.selectOptions(secondaryEmploymentSelect(), "Ja");
    expect(
      screen.getByLabelText("Art der bestehenden Beschäftigung", { exact: false }),
    ).toBeInTheDocument();

    await user.selectOptions(secondaryEmploymentSelect(), "Nein");
    expect(
      screen.queryByLabelText("Art der bestehenden Beschäftigung", { exact: false }),
    ).not.toBeInTheDocument();
  });

  test("'Ja' reveals the employment-type field, required", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.selectOptions(currentStatusSelect(), "Hauptbeschäftigung");
    await user.selectOptions(secondaryEmploymentSelect(), "Ja");
    await answerT2Questions(user);
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    expect(
      await screen.findByText("Bitte wählen Sie die Art der bestehenden Beschäftigung aus."),
    ).toBeInTheDocument();
    expect(mockedSaveAction).not.toHaveBeenCalled();
  });

  test.each([
    ["mini_job", "Minijob"],
    ["short_term", "Kurzfristige Beschäftigung"],
    ["part_time", "Teilzeit"],
    ["other", "Sonstiges"],
  ])("secondary employment type option %s (%s) is selectable", async (value, label) => {
    const user = userEvent.setup();
    mockedSaveAction.mockResolvedValue({ success: true });
    renderForm();

    await user.selectOptions(currentStatusSelect(), "Hauptbeschäftigung");
    await user.selectOptions(secondaryEmploymentSelect(), "Ja");
    await user.selectOptions(
      screen.getByLabelText("Art der bestehenden Beschäftigung", { exact: false }),
      label,
    );

    if (value === "other") {
      await user.type(
        screen.getByLabelText("Sonstige Beschäftigungsart", { exact: false }),
        "Freelance",
      );
    }

    await answerT2Questions(user);
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    await waitFor(() => expect(mockedSaveAction).toHaveBeenCalledTimes(1));
    expect(mockedSaveAction).toHaveBeenCalledWith(
      RESUME_TOKEN_ID,
      expect.objectContaining({ secondaryEmploymentType: value }),
      DATE_CONTEXT.year,
      SECONDARY_QUESTION_VERSION,
    );
  });

  test("secondary employment type=other reveals and requires an explanation", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.selectOptions(currentStatusSelect(), "Hauptbeschäftigung");
    await user.selectOptions(secondaryEmploymentSelect(), "Ja");
    await user.selectOptions(
      screen.getByLabelText("Art der bestehenden Beschäftigung", { exact: false }),
      "Sonstiges",
    );
    expect(
      screen.getByLabelText("Sonstige Beschäftigungsart", { exact: false }),
    ).toBeInTheDocument();

    await answerT2Questions(user);
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    expect(
      await screen.findByText("Bitte beschreiben Sie die Art der bestehenden Beschäftigung."),
    ).toBeInTheDocument();
    expect(mockedSaveAction).not.toHaveBeenCalled();
  });

  test("switching secondary employment type away from 'other' clears the stale explanation", async () => {
    const user = userEvent.setup();
    mockedSaveAction.mockResolvedValue({ success: true });
    renderForm();

    await user.selectOptions(currentStatusSelect(), "Hauptbeschäftigung");
    await user.selectOptions(secondaryEmploymentSelect(), "Ja");
    await user.selectOptions(
      screen.getByLabelText("Art der bestehenden Beschäftigung", { exact: false }),
      "Sonstiges",
    );
    await user.type(
      screen.getByLabelText("Sonstige Beschäftigungsart", { exact: false }),
      "stale text",
    );

    await user.selectOptions(
      screen.getByLabelText("Art der bestehenden Beschäftigung", { exact: false }),
      "Minijob",
    );
    expect(
      screen.queryByLabelText("Sonstige Beschäftigungsart", { exact: false }),
    ).not.toBeInTheDocument();

    await answerT2Questions(user);
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    await waitFor(() => expect(mockedSaveAction).toHaveBeenCalledTimes(1));
    expect(mockedSaveAction).toHaveBeenCalledWith(
      RESUME_TOKEN_ID,
      expect.objectContaining({ secondaryEmploymentType: "mini_job", secondaryEmploymentOther: "" }),
      DATE_CONTEXT.year,
      SECONDARY_QUESTION_VERSION,
    );
  });
});

describe("EmploymentForm — Nebenbeschäftigung: Vollzeit removed, employer / training company added", () => {
  test("Vollzeit is not offered as an existing-employment type", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.selectOptions(secondaryEmploymentSelect(), "Ja");
    const labels = Array.from((secondaryTypeSelect() as HTMLSelectElement).options)
      .map((option) => option.textContent)
      .filter((text) => text !== "Bitte wählen");
    expect(labels).toEqual(["Minijob", "Kurzfristige Beschäftigung", "Teilzeit", "Sonstiges"]);
  });

  test("the Hauptbeschäftigung's own Vollzeit/Teilzeit choice is unaffected", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.selectOptions(currentStatusSelect(), "Hauptbeschäftigung");
    const scope = screen.getByLabelText("Beschäftigungsumfang", { exact: false }) as HTMLSelectElement;
    expect(Array.from(scope.options).map((o) => o.textContent)).toContain("Vollzeit");
  });

  test("the employer field is hidden until a type is selected, and never for 'Nein'", async () => {
    const user = userEvent.setup();
    renderForm();

    expect(screen.queryByLabelText(SECONDARY_EMPLOYER_LABEL)).not.toBeInTheDocument();
    await user.selectOptions(secondaryEmploymentSelect(), "Nein");
    expect(screen.queryByLabelText(SECONDARY_EMPLOYER_LABEL)).not.toBeInTheDocument();

    await user.selectOptions(secondaryEmploymentSelect(), "Ja");
    expect(screen.queryByLabelText(SECONDARY_EMPLOYER_LABEL)).not.toBeInTheDocument();

    await user.selectOptions(secondaryTypeSelect(), "Minijob");
    expect(screen.getByLabelText(SECONDARY_EMPLOYER_LABEL)).toBeRequired();
  });

  test("the employer field follows the type (and the optional 'Sonstige' text) in the DOM", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.selectOptions(secondaryEmploymentSelect(), "Ja");
    await user.selectOptions(secondaryTypeSelect(), "Sonstiges");
    const typeEl = secondaryTypeSelect();
    const other = screen.getByLabelText("Sonstige Beschäftigungsart", { exact: false });
    const employer = screen.getByLabelText(SECONDARY_EMPLOYER_LABEL);
    expect(typeEl.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(other.compareDocumentPosition(employer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  test("a typed secondary employment cannot be saved without the employer name", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.selectOptions(currentStatusSelect(), "Hauptbeschäftigung");
    await user.selectOptions(secondaryEmploymentSelect(), "Ja");
    await user.selectOptions(secondaryTypeSelect(), "Teilzeit");
    await answerT2Questions(user, { secondaryEmployer: false });
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    expect(
      await screen.findByText("Bitte geben Sie den Namen des Arbeitgebers bzw. Ausbildungsbetriebs ein."),
    ).toBeInTheDocument();
    expect(mockedSaveAction).not.toHaveBeenCalled();
  });

  test("a whitespace-only employer name is rejected", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.selectOptions(currentStatusSelect(), "Hauptbeschäftigung");
    await user.selectOptions(secondaryEmploymentSelect(), "Ja");
    await user.selectOptions(secondaryTypeSelect(), "Teilzeit");
    await user.type(screen.getByLabelText(SECONDARY_EMPLOYER_LABEL), "   ");
    await answerT2Questions(user, { secondaryEmployer: false });
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    expect(
      await screen.findByText("Bitte geben Sie den Namen des Arbeitgebers bzw. Ausbildungsbetriebs ein."),
    ).toBeInTheDocument();
    expect(mockedSaveAction).not.toHaveBeenCalled();
  });

  test("more than 100 characters is rejected", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.selectOptions(currentStatusSelect(), "Hauptbeschäftigung");
    await user.selectOptions(secondaryEmploymentSelect(), "Ja");
    await user.selectOptions(secondaryTypeSelect(), "Teilzeit");
    fireEvent.change(screen.getByLabelText(SECONDARY_EMPLOYER_LABEL), { target: { value: "a".repeat(101) } });
    await answerT2Questions(user, { secondaryEmployer: false });
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    expect(await screen.findByText("Bitte geben Sie höchstens 100 Zeichen ein.")).toBeInTheDocument();
    expect(mockedSaveAction).not.toHaveBeenCalled();
  });

  test("changing between supported types keeps the entered employer name and saves it", async () => {
    const user = userEvent.setup();
    mockedSaveAction.mockResolvedValue({ success: true });
    renderForm();

    await user.selectOptions(currentStatusSelect(), "Hauptbeschäftigung");
    await user.selectOptions(secondaryEmploymentSelect(), "Ja");
    await user.selectOptions(secondaryTypeSelect(), "Minijob");
    await user.type(screen.getByLabelText(SECONDARY_EMPLOYER_LABEL), "Nebenjob GmbH");
    await user.selectOptions(secondaryTypeSelect(), "Teilzeit");

    expect(screen.getByLabelText(SECONDARY_EMPLOYER_LABEL)).toHaveValue("Nebenjob GmbH");
    await answerT2Questions(user);
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    await waitFor(() => expect(mockedSaveAction).toHaveBeenCalledTimes(1));
    expect(mockedSaveAction).toHaveBeenCalledWith(
      RESUME_TOKEN_ID,
      expect.objectContaining({ secondaryEmploymentType: "part_time", secondaryEmployerName: "Nebenjob GmbH" }),
      DATE_CONTEXT.year,
      SECONDARY_QUESTION_VERSION,
    );
  });

  test("switching to 'Nein' clears the employer name — it is not sent and stays cleared if 'Ja' is picked again", async () => {
    const user = userEvent.setup();
    mockedSaveAction.mockResolvedValue({ success: true });
    renderForm();

    await user.selectOptions(currentStatusSelect(), "Hauptbeschäftigung");
    await user.selectOptions(secondaryEmploymentSelect(), "Ja");
    await user.selectOptions(secondaryTypeSelect(), "Minijob");
    await user.type(screen.getByLabelText(SECONDARY_EMPLOYER_LABEL), "Stale GmbH");

    await user.selectOptions(secondaryEmploymentSelect(), "Nein");
    expect(screen.queryByLabelText(SECONDARY_EMPLOYER_LABEL)).not.toBeInTheDocument();

    await answerT2Questions(user);
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));
    await waitFor(() => expect(mockedSaveAction).toHaveBeenCalledTimes(1));
    expect(mockedSaveAction).toHaveBeenCalledWith(
      RESUME_TOKEN_ID,
      expect.objectContaining({ secondaryEmployerName: "", secondaryEmploymentType: "" }),
      DATE_CONTEXT.year,
      SECONDARY_QUESTION_VERSION,
    );

    await user.selectOptions(secondaryEmploymentSelect(), "Ja");
    await user.selectOptions(secondaryTypeSelect(), "Minijob");
    expect(screen.getByLabelText(SECONDARY_EMPLOYER_LABEL)).toHaveValue("");
  });

  test("resume restores a saved employer name", () => {
    renderForm({
      initialValues: {
        ...EMPTY_INITIAL_VALUES,
        currentStatus: "job_seeking",
        hasSecondaryEmployment: "yes",
        secondaryEmploymentType: "short_term",
        secondaryEmployerName: "Nebenjob GmbH",
      },
    });

    expect(screen.getByLabelText(SECONDARY_EMPLOYER_LABEL)).toHaveValue("Nebenjob GmbH");
  });

  test("the Hauptbeschäftigung employer and the secondary employer are separate fields", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.selectOptions(currentStatusSelect(), "Hauptbeschäftigung");
    await user.selectOptions(secondaryEmploymentSelect(), "Ja");
    await user.selectOptions(secondaryTypeSelect(), "Minijob");

    const main = screen.getByLabelText(/^Name des Arbeitgebers\s*\*?$/);
    const secondary = screen.getByLabelText(SECONDARY_EMPLOYER_LABEL);
    expect(main).not.toBe(secondary);
    await user.type(main, "Haupt GmbH");
    expect(secondary).toHaveValue("");
  });

  test("a historical stored Vollzeit is shown as 'bitte neu auswählen' and must be replaced before saving", async () => {
    const user = userEvent.setup();
    mockedSaveAction.mockResolvedValue({ success: true });
    renderForm({
      initialValues: {
        ...EMPTY_INITIAL_VALUES,
        currentStatus: "job_seeking",
        hasSecondaryEmployment: "yes",
        secondaryEmploymentType: "full_time",
        secondaryEmployerName: "",
      },
    });

    expect(secondaryTypeSelect()).toHaveValue("full_time");
    expect(screen.getByText("Vollzeit (bitte neu auswählen)")).toBeInTheDocument();

    await user.type(screen.getByLabelText(SECONDARY_EMPLOYER_LABEL), "Alter Arbeitgeber");
    await answerT2Questions(user);
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    expect(
      await screen.findByText("Bitte wählen Sie die Art der bestehenden Beschäftigung aus."),
    ).toBeInTheDocument();
    expect(mockedSaveAction).not.toHaveBeenCalled();

    await user.selectOptions(secondaryTypeSelect(), "Teilzeit");
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));
    await waitFor(() => expect(mockedSaveAction).toHaveBeenCalledTimes(1));
    expect(mockedSaveAction).toHaveBeenCalledWith(
      RESUME_TOKEN_ID,
      expect.objectContaining({ secondaryEmploymentType: "part_time", secondaryEmployerName: "Alter Arbeitgeber" }),
      DATE_CONTEXT.year,
      SECONDARY_QUESTION_VERSION,
    );
  });
});

describe("EmploymentForm — obsolete fields never render", () => {
  test("preferred employment type, weekly hours, and employment priority are never rendered", () => {
    renderForm();

    expect(screen.queryByLabelText(/Art der Beschäftigung/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/Wochenstunden/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/Haupt- oder Nebenbeschäftigung/i)).not.toBeInTheDocument();
    // T2: "Hauptbeschäftigung" is now a current-status option and
    // Vollzeit/Teilzeit lives under the new "Beschäftigungsumfang" field
    // (shown only for Hauptbeschäftigung) — neither revives the legacy
    // preferred_employment_type/employment_priority questions.
    expect(screen.queryByLabelText("Beschäftigungsumfang", { exact: false })).not.toBeInTheDocument();
    expect(screen.queryByText(/Minijob/i)).not.toBeInTheDocument();
  });
});

describe("EmploymentForm — certificate upload block", () => {
  test("school student shows the certificate upload when the server requirement already matches, without persisting again", async () => {
    renderForm({
      initialValues: { ...EMPTY_INITIAL_VALUES, currentStatus: "school_student" },
      certificateRequirement: schoolCertificateRequirement(),
    });

    const uploadRow = screen.getByTestId("document-upload-row");
    expect(uploadRow).toHaveAttribute("data-requirement-type", "school_certificate");
    expect(screen.queryByText("Der Upload wird vorbereitet …")).not.toBeInTheDocument();

    // Already in sync (certificateUploadReady) — nothing to persist.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mockedPersistCurrentStatusAction).not.toHaveBeenCalled();
  });

  test("university student shows the enrollment-certificate upload only when the requirement matches", () => {
    renderForm({
      initialValues: { ...EMPTY_INITIAL_VALUES, currentStatus: "university_student" },
      certificateRequirement: schoolCertificateRequirement({
        id: "req-uni-1",
        documentType: "university_enrollment_certificate",
      }),
    });

    const uploadRow = screen.getByTestId("document-upload-row");
    expect(uploadRow).toHaveAttribute("data-requirement-type", "university_enrollment_certificate");
  });

  test("a not-yet-seeded requirement immediately persists current_status and shows a preparing notice, not a save-first blocker", async () => {
    mockedPersistCurrentStatusAction.mockResolvedValue({ success: true });
    renderForm({
      initialValues: { ...EMPTY_INITIAL_VALUES, currentStatus: "school_student" },
      certificateRequirement: null,
    });

    expect(screen.getByText("Der Upload wird vorbereitet …")).toBeInTheDocument();
    expect(screen.queryByTestId("document-upload-row")).not.toBeInTheDocument();

    await waitFor(() =>
      expect(mockedPersistCurrentStatusAction).toHaveBeenCalledWith(RESUME_TOKEN_ID, "school_student"),
    );
    await waitFor(() => expect(refreshMock).toHaveBeenCalled());
  });

  test("a requirement belonging to a different (stale) status also persists current_status and shows the preparing notice", async () => {
    mockedPersistCurrentStatusAction.mockResolvedValue({ success: true });
    renderForm({
      initialValues: { ...EMPTY_INITIAL_VALUES, currentStatus: "school_student" },
      certificateRequirement: schoolCertificateRequirement({
        documentType: "university_enrollment_certificate",
      }),
    });

    expect(screen.getByText("Der Upload wird vorbereitet …")).toBeInTheDocument();
    expect(screen.queryByTestId("document-upload-row")).not.toBeInTheDocument();

    await waitFor(() =>
      expect(mockedPersistCurrentStatusAction).toHaveBeenCalledWith(RESUME_TOKEN_ID, "school_student"),
    );
  });

  test("Ticket 5.13.2: a failed persist stops the indefinite preparing state and shows a generic, dismissable error", async () => {
    mockedPersistCurrentStatusAction.mockResolvedValue({
      success: false,
      error: "Bei der Verarbeitung Ihrer Anfrage ist ein Fehler aufgetreten. Bitte versuchen Sie es später erneut.",
    });
    renderForm({
      initialValues: { ...EMPTY_INITIAL_VALUES, currentStatus: "school_student" },
      certificateRequirement: null,
    });

    // Not asserting an exact call count: react-hook-form's useWatch can
    // legitimately re-render (and so re-run this effect) more than
    // once around mount — what matters is that a failure never calls
    // router.refresh and never leaves the "preparing" text stuck.
    await waitFor(() => expect(mockedPersistCurrentStatusAction).toHaveBeenCalled());
    expect(refreshMock).not.toHaveBeenCalled();
    expect(screen.queryByText("Der Upload wird vorbereitet …")).not.toBeInTheDocument();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "Der Dokumenten-Upload konnte nicht vorbereitet werden. Bitte versuchen Sie es erneut.",
    );
    expect(screen.getByRole("button", { name: "Erneut versuchen" })).toBeInTheDocument();
  });

  test("a raw backend error string is never rendered — only the generic German message appears", async () => {
    mockedPersistCurrentStatusAction.mockResolvedValue({
      success: false,
      error: "P0002: applicant profile not found for 11111111-1111-1111-1111-111111111111",
    });
    renderForm({
      initialValues: { ...EMPTY_INITIAL_VALUES, currentStatus: "school_student" },
      certificateRequirement: null,
    });

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "Der Dokumenten-Upload konnte nicht vorbereitet werden. Bitte versuchen Sie es erneut.",
    );
    expect(screen.queryByText(/P0002/)).not.toBeInTheDocument();
    expect(screen.queryByText(/11111111-1111-1111-1111-111111111111/)).not.toBeInTheDocument();
  });

  test("the selected status and an unrelated field's value survive a persist failure — no reset, no navigation", async () => {
    mockedPersistCurrentStatusAction.mockResolvedValue({
      success: false,
      error: "raw backend detail that must never surface",
    });
    renderForm({
      initialValues: { ...EMPTY_INITIAL_VALUES, currentStatus: "school_student" },
      certificateRequirement: null,
    });

    await screen.findByRole("alert");

    fireEvent.change(screen.getByLabelText("Frühestmöglicher Eintrittstermin", { exact: false }), {
      target: { value: "2027-06-01" },
    });

    expect(currentStatusSelect()).toHaveValue("school_student");
    expect(
      screen.getByLabelText("Frühestmöglicher Eintrittstermin", { exact: false }),
    ).toHaveValue("2027-06-01");
    expect(pushMock).not.toHaveBeenCalled();
  });

  test("clicking 'Erneut versuchen' triggers a fresh attempt and succeeds once the action stops failing", async () => {
    const user = userEvent.setup();
    // Fails until explicitly flipped — robust against however many
    // times the effect happens to run before the user clicks retry
    // (mount-time re-renders from useWatch must not accidentally
    // consume a canned one-time success and mask what retry does).
    let shouldSucceed = false;
    mockedPersistCurrentStatusAction.mockImplementation(async () =>
      shouldSucceed
        ? { success: true }
        : { success: false, error: "raw backend detail that must never surface" },
    );
    renderForm({
      initialValues: { ...EMPTY_INITIAL_VALUES, currentStatus: "school_student" },
      certificateRequirement: null,
    });

    const retryButton = await screen.findByRole("button", { name: "Erneut versuchen" });
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Der Dokumenten-Upload konnte nicht vorbereitet werden. Bitte versuchen Sie es erneut.",
    );

    shouldSucceed = true;
    await user.click(retryButton);

    await waitFor(() => expect(refreshMock).toHaveBeenCalled());
    // The error/retry UI is replaced by the preparing state again
    // while the fresh attempt is in flight, not left showing stale.
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  test("a stale response for an earlier status selection cannot overwrite the newer status's card (race protection)", async () => {
    const user = userEvent.setup();
    const pendingResolvers: Record<
      string,
      Array<(result: { success: true } | { success: false; error: string }) => void>
    > = {};
    mockedPersistCurrentStatusAction.mockImplementation(
      (_resumeTokenId: string, status: string) =>
        new Promise((resolve) => {
          (pendingResolvers[status] ??= []).push(resolve);
        }),
    );

    renderForm({
      initialValues: { ...EMPTY_INITIAL_VALUES, currentStatus: "school_student" },
      certificateRequirement: null,
    });

    await waitFor(() => expect(pendingResolvers.school_student?.length ?? 0).toBeGreaterThan(0));

    // Switch to Student/in before the school_student request(s) ever
    // resolve — this starts an independent, newer attempt.
    await user.selectOptions(currentStatusSelect(), "Student/in");
    await waitFor(() =>
      expect(pendingResolvers.university_student?.length ?? 0).toBeGreaterThan(0),
    );

    // The stale school_student attempt(s) now resolve successfully —
    // this must never refresh the page for content that no longer
    // matches what's currently selected.
    pendingResolvers.school_student!.forEach((resolve) => resolve({ success: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(refreshMock).not.toHaveBeenCalled();
    expect(screen.getByText("Der Upload wird vorbereitet …")).toBeInTheDocument();

    // Only the current (university_student) attempt resolving is
    // allowed to trigger a refresh.
    pendingResolvers.university_student!.forEach((resolve) => resolve({ success: true }));
    await waitFor(() => expect(refreshMock).toHaveBeenCalledTimes(1));
  });

  test("unrelated statuses show no certificate block at all", async () => {
    const user = userEvent.setup();
    mockedPersistCurrentStatusAction.mockResolvedValue({ success: true });
    renderForm({
      initialValues: { ...EMPTY_INITIAL_VALUES, currentStatus: "employed" },
      certificateRequirement: null,
    });

    expect(screen.queryByTestId("document-upload-row")).not.toBeInTheDocument();
    expect(screen.queryByText("Der Upload wird vorbereitet …")).not.toBeInTheDocument();
    expect(mockedPersistCurrentStatusAction).not.toHaveBeenCalled();

    // Live-switching to school_student without a matching saved
    // requirement (still null — the server hasn't re-seeded yet)
    // immediately persists current_status and shows the preparing
    // notice, not the upload itself yet (that only appears once the
    // server-loaded requirement, delivered via router.refresh(), is
    // back in sync).
    await user.selectOptions(currentStatusSelect(), "Schüler/in");
    expect(screen.getByText("Der Upload wird vorbereitet …")).toBeInTheDocument();
    await waitFor(() =>
      expect(mockedPersistCurrentStatusAction).toHaveBeenCalledWith(RESUME_TOKEN_ID, "school_student"),
    );
  });

  test("apprentice shows no certificate/apprenticeship-document upload block", () => {
    renderForm({
      initialValues: { ...EMPTY_INITIAL_VALUES, currentStatus: "apprentice" },
      certificateRequirement: schoolCertificateRequirement(),
    });

    expect(screen.queryByTestId("document-upload-row")).not.toBeInTheDocument();
    expect(screen.queryByText("Der Upload wird vorbereitet …")).not.toBeInTheDocument();
    expect(mockedPersistCurrentStatusAction).not.toHaveBeenCalled();
  });

  test("the apprenticeship company-name field remains intact alongside the absent certificate block", () => {
    renderForm({
      initialValues: { ...EMPTY_INITIAL_VALUES, currentStatus: "apprentice" },
    });

    expect(screen.getByLabelText("Name des Ausbildungsbetriebs", { exact: false })).toBeInTheDocument();
  });

  test("certificateLoadFailed shows the unavailable message instead of the upload row, and never retries the persist", async () => {
    renderForm({
      initialValues: { ...EMPTY_INITIAL_VALUES, currentStatus: "school_student" },
      certificateRequirement: schoolCertificateRequirement(),
      certificateLoadFailed: true,
    });

    expect(
      screen.getByText("Der Upload ist aktuell nicht verfügbar. Bitte versuchen Sie es später erneut."),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("document-upload-row")).not.toBeInTheDocument();

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mockedPersistCurrentStatusAction).not.toHaveBeenCalled();
  });

  test.each([true, false])(
    "certificateReadOnly=%s is passed through to DocumentUploadRow unchanged",
    (readOnly) => {
      renderForm({
        initialValues: { ...EMPTY_INITIAL_VALUES, currentStatus: "school_student" },
        certificateRequirement: schoolCertificateRequirement(),
        certificateReadOnly: readOnly,
      });

      expect(screen.getByTestId("document-upload-row")).toHaveAttribute(
        "data-read-only",
        String(readOnly),
      );
    },
  );
});

describe("EmploymentForm — submission, errors, and navigation", () => {
  test("server error renders with role=alert", async () => {
    const user = userEvent.setup();
    mockedSaveAction.mockResolvedValue({
      success: false,
      error: "Bei der Verarbeitung Ihrer Anfrage ist ein Fehler aufgetreten. Bitte versuchen Sie es später erneut.",
    });
    renderForm();

    await user.selectOptions(currentStatusSelect(), "Hauptbeschäftigung");
    await user.selectOptions(secondaryEmploymentSelect(), "Nein");
    await answerT2Questions(user);
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "Bei der Verarbeitung Ihrer Anfrage ist ein Fehler aufgetreten. Bitte versuchen Sie es später erneut.",
    );
  });

  test("on success, navigates to the bank-tax step", async () => {
    const user = userEvent.setup();
    mockedSaveAction.mockResolvedValue({ success: true });
    renderForm();

    await user.selectOptions(currentStatusSelect(), "Hauptbeschäftigung");
    await user.selectOptions(secondaryEmploymentSelect(), "Nein");
    await answerT2Questions(user);
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    await waitFor(() =>
      expect(pushMock).toHaveBeenCalledWith(`/onboarding/${RESUME_TOKEN_ID}/bank-tax`),
    );
  });

  test("submit button is disabled while the action is pending", async () => {
    const user = userEvent.setup();
    let resolveAction!: (value: { success: true }) => void;
    mockedSaveAction.mockImplementation(() => new Promise((resolve) => { resolveAction = resolve; }));
    renderForm();

    await user.selectOptions(currentStatusSelect(), "Hauptbeschäftigung");
    await user.selectOptions(secondaryEmploymentSelect(), "Nein");
    await answerT2Questions(user);
    const submitButton = screen.getByRole("button", { name: "Speichern und weiter" });
    await user.click(submitButton);

    await waitFor(() => expect(submitButton).toBeDisabled());
    resolveAction({ success: true });
    await waitFor(() => expect(submitButton).not.toBeDisabled());
  });

  test("accessibility wiring: aria-invalid/aria-describedby on a validation error", async () => {
    const user = userEvent.setup();
    renderForm();

    await answerT2Questions(user);
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    const statusSelect = await screen.findByLabelText("Aktueller Status", { exact: false });
    await waitFor(() => expect(statusSelect).toHaveAttribute("aria-invalid", "true"));

    const describedBy = statusSelect.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy!)).toHaveTextContent(
      "Bitte wählen Sie Ihren aktuellen Status aus.",
    );
  });
});

// ---------------------------------------------------------------------
// T2 — Hauptbeschäftigung / Werkstudent, Vorbeschäftigung, Kurzfristige
// Beschäftigung, resume and the year boundary
// ---------------------------------------------------------------------

const SAVE = { name: "Speichern und weiter" };

describe("EmploymentForm (T2) — Hauptbeschäftigung and Werkstudent", () => {
  test("status labels: employed is presented as Hauptbeschäftigung, working_student as Werkstudent", () => {
    renderForm();
    const options = Array.from(
      (currentStatusSelect() as HTMLSelectElement).options,
    ).map((option) => [option.value, option.textContent]);
    expect(options).toEqual(
      expect.arrayContaining([
        ["employed", "Hauptbeschäftigung"],
        ["working_student", "Werkstudent"],
      ]),
    );
  });

  test("Hauptbeschäftigung requires employer and Beschäftigungsumfang (Vollzeit/Teilzeit)", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.selectOptions(currentStatusSelect(), "Hauptbeschäftigung");
    const scope = screen.getByLabelText("Beschäftigungsumfang", { exact: false }) as HTMLSelectElement;
    expect(Array.from(scope.options).map((option) => option.textContent)).toEqual([
      "Bitte wählen",
      "Vollzeit",
      "Teilzeit",
    ]);

    await user.selectOptions(secondaryEmploymentSelect(), "Nein");
    await user.selectOptions(agencySelect(), "Nein");
    await user.selectOptions(shortTermSelect(), "Nein");
    await user.click(screen.getByRole("button", SAVE));

    expect(await screen.findByText("Bitte geben Sie den Namen Ihres Arbeitgebers ein.")).toBeInTheDocument();
    expect(screen.getByText("Bitte wählen Sie den Beschäftigungsumfang aus.")).toBeInTheDocument();
    expect(mockedSaveAction).not.toHaveBeenCalled();
  });

  test("Werkstudent requires the employer only — no Beschäftigungsumfang, no certificate upload", async () => {
    const user = userEvent.setup();
    mockedSaveAction.mockResolvedValue({ success: true });
    renderForm();

    await user.selectOptions(currentStatusSelect(), "Werkstudent");
    expect(screen.getByLabelText(/^Name des Arbeitgebers\s*\*?$/)).toBeInTheDocument();
    expect(screen.queryByLabelText("Beschäftigungsumfang", { exact: false })).not.toBeInTheDocument();
    expect(screen.queryByTestId("document-upload-row")).not.toBeInTheDocument();
    expect(screen.queryByText("Der Upload wird vorbereitet …")).not.toBeInTheDocument();
    expect(mockedPersistCurrentStatusAction).not.toHaveBeenCalled();

    await user.selectOptions(secondaryEmploymentSelect(), "Nein");
    await user.type(screen.getByLabelText(/^Name des Arbeitgebers\s*\*?$/), "Werk AG");
    await user.selectOptions(agencySelect(), "Nein");
    await user.selectOptions(shortTermSelect(), "Nein");
    await user.click(screen.getByRole("button", SAVE));

    await waitFor(() => expect(mockedSaveAction).toHaveBeenCalledTimes(1));
    expect(mockedSaveAction).toHaveBeenCalledWith(
      RESUME_TOKEN_ID,
      expect.objectContaining({
        currentStatus: "working_student",
        currentEmployerName: "Werk AG",
        currentEmploymentType: "",
      }),
      2026,
      SECONDARY_QUESTION_VERSION,
    );
  });

  test("switching from Hauptbeschäftigung to another status clears employer and Beschäftigungsumfang", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.selectOptions(currentStatusSelect(), "Hauptbeschäftigung");
    await user.type(screen.getByLabelText(/^Name des Arbeitgebers\s*\*?$/), "Alt GmbH");
    await user.selectOptions(screen.getByLabelText("Beschäftigungsumfang", { exact: false }), "Teilzeit");

    await user.selectOptions(currentStatusSelect(), "Arbeitssuchend");
    expect(screen.queryByLabelText(/^Name des Arbeitgebers\s*\*?$/)).not.toBeInTheDocument();

    await user.selectOptions(currentStatusSelect(), "Hauptbeschäftigung");
    expect(screen.getByLabelText(/^Name des Arbeitgebers\s*\*?$/)).toHaveValue("");
    expect(screen.getByLabelText("Beschäftigungsumfang", { exact: false })).toHaveValue("");
  });
});

describe("EmploymentForm (T2) — Vorbeschäftigung über Personaldienstleister", () => {
  async function fillBase(user: ReturnType<typeof userEvent.setup>) {
    await user.selectOptions(currentStatusSelect(), "Arbeitssuchend");
    await user.selectOptions(secondaryEmploymentSelect(), "Nein");
    await user.selectOptions(shortTermSelect(), "Nein");
  }

  test("the answer is required; the window start is shown", async () => {
    const user = userEvent.setup();
    renderForm();
    expect(screen.getByText(/seit dem 06\.02\.2025/)).toBeInTheDocument();

    await user.selectOptions(currentStatusSelect(), "Arbeitssuchend");
    await user.selectOptions(secondaryEmploymentSelect(), "Nein");
    await user.selectOptions(shortTermSelect(), "Nein");
    await user.click(screen.getByRole("button", SAVE));

    expect(
      await screen.findByText(
        "Bitte geben Sie an, ob Sie in den letzten 18 Monaten über ein Personaldienstleistungsunternehmen beschäftigt waren.",
      ),
    ).toBeInTheDocument();
    expect(mockedSaveAction).not.toHaveBeenCalled();
  });

  test("Ja reveals and requires employer, von, bis and Kunde/Einsatzbetrieb", async () => {
    const user = userEvent.setup();
    renderForm();
    await fillBase(user);

    await user.selectOptions(agencySelect(), "Ja");
    await user.click(screen.getByRole("button", SAVE));

    expect(
      await screen.findByText("Bitte geben Sie den Namen des Personaldienstleistungsunternehmens ein."),
    ).toBeInTheDocument();
    expect(screen.getByText("Bitte geben Sie an, seit wann Sie dort beschäftigt waren.")).toBeInTheDocument();
    expect(screen.getByText("Bitte geben Sie an, bis wann Sie dort beschäftigt waren.")).toBeInTheDocument();
    expect(screen.getByText("Bitte geben Sie den Kunden bzw. Einsatzbetrieb ein.")).toBeInTheDocument();
    expect(mockedSaveAction).not.toHaveBeenCalled();
  });

  test("bis in the future, von after bis, and a period before the window are rejected", async () => {
    const user = userEvent.setup();
    renderForm();
    await fillBase(user);
    await user.selectOptions(agencySelect(), "Ja");
    await user.type(screen.getByLabelText("Name des Personaldienstleistungsunternehmens", { exact: false }), "ZA AG");
    await user.type(screen.getByLabelText("Kunde / Einsatzbetrieb", { exact: false }), "Kunde GmbH");

    const from = screen.getByLabelText("Beschäftigt von", { exact: false });
    const to = screen.getByLabelText("Beschäftigt bis", { exact: false });
    expect(to).toHaveAttribute("max", "2026-08-06");

    fireEvent.change(from, { target: { value: "2026-01-01" } });
    fireEvent.change(to, { target: { value: "2026-08-07" } });
    await user.click(screen.getByRole("button", SAVE));
    expect(await screen.findByText("Das Enddatum darf nicht in der Zukunft liegen.")).toBeInTheDocument();

    fireEvent.change(from, { target: { value: "2026-05-01" } });
    fireEvent.change(to, { target: { value: "2026-04-30" } });
    await user.click(screen.getByRole("button", SAVE));
    expect(await screen.findByText("Das Beginndatum darf nicht nach dem Enddatum liegen.")).toBeInTheDocument();

    fireEvent.change(from, { target: { value: "2024-01-01" } });
    fireEvent.change(to, { target: { value: "2025-02-05" } });
    await user.click(screen.getByRole("button", SAVE));
    expect(
      await screen.findByText(/beginnt am 06\.02\.2025\. Der angegebene Zeitraum liegt davor/),
    ).toBeInTheDocument();

    expect(mockedSaveAction).not.toHaveBeenCalled();
  });

  test("a complete Ja period is saved", async () => {
    const user = userEvent.setup();
    mockedSaveAction.mockResolvedValue({ success: true });
    renderForm();
    await fillBase(user);
    await user.selectOptions(agencySelect(), "Ja");
    await user.type(screen.getByLabelText("Name des Personaldienstleistungsunternehmens", { exact: false }), "ZA AG");
    fireEvent.change(screen.getByLabelText("Beschäftigt von", { exact: false }), { target: { value: "2025-02-01" } });
    fireEvent.change(screen.getByLabelText("Beschäftigt bis", { exact: false }), { target: { value: "2025-02-06" } });
    await user.type(screen.getByLabelText("Kunde / Einsatzbetrieb", { exact: false }), "Kunde GmbH");
    await user.click(screen.getByRole("button", SAVE));

    await waitFor(() => expect(mockedSaveAction).toHaveBeenCalledTimes(1));
    expect(mockedSaveAction).toHaveBeenCalledWith(
      RESUME_TOKEN_ID,
      expect.objectContaining({
        hadTempAgencyEmployment18m: "yes",
        priorAgencyEmployerName: "ZA AG",
        priorAgencyFrom: "2025-02-01",
        priorAgencyTo: "2025-02-06",
        priorAgencyClientName: "Kunde GmbH",
      }),
      2026,
      SECONDARY_QUESTION_VERSION,
    );
  });

  test("Nein hides and clears the details", async () => {
    const user = userEvent.setup();
    renderForm();
    await user.selectOptions(agencySelect(), "Ja");
    await user.type(screen.getByLabelText("Name des Personaldienstleistungsunternehmens", { exact: false }), "ZA AG");

    await user.selectOptions(agencySelect(), "Nein");
    expect(
      screen.queryByLabelText("Name des Personaldienstleistungsunternehmens", { exact: false }),
    ).not.toBeInTheDocument();

    await user.selectOptions(agencySelect(), "Ja");
    expect(screen.getByLabelText("Name des Personaldienstleistungsunternehmens", { exact: false })).toHaveValue("");
  });

  test("a saved Ja period that drifted out of the 18-month window is kept, explained, and must be updated", async () => {
    const user = userEvent.setup();
    renderForm({
      initialValues: {
        ...EMPTY_INITIAL_VALUES,
        currentStatus: "job_seeking",
        hasSecondaryEmployment: "no",
        hadTempAgencyEmployment18m: "yes",
        priorAgencyEmployerName: "ZA AG",
        priorAgencyFrom: "2024-06-01",
        priorAgencyTo: "2025-01-31",
        priorAgencyClientName: "Kunde GmbH",
        hadShortTermEmploymentThisYear: "no",
      },
      priorAgencyOutsideWindow: true,
    });

    expect(agencySelect()).toHaveValue("yes");
    expect(screen.getByText(/hat sich seit Ihrer letzten Angabe verschoben/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", SAVE));
    expect(
      await screen.findByText(/beginnt am 06\.02\.2025\. Der angegebene Zeitraum liegt davor/),
    ).toBeInTheDocument();
    expect(mockedSaveAction).not.toHaveBeenCalled();
  });
});

describe("EmploymentForm (T2) — Kurzfristige Beschäftigung (year-bound)", () => {
  test("the question names the server-provided calendar year and is distinct from Nebenbeschäftigung", () => {
    renderForm({ dateContext: { today: "2027-01-01", year: 2027 } });
    expect(shortTermSelect(2027)).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Kurzfristige Beschäftigung im Jahr 2027" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Aktuelle Nebenbeschäftigung" })).toBeInTheDocument();
  });

  test("Ja reveals and requires the number of days (1..366)", async () => {
    const user = userEvent.setup();
    renderForm();
    await user.selectOptions(currentStatusSelect(), "Arbeitssuchend");
    await user.selectOptions(secondaryEmploymentSelect(), "Nein");
    await user.selectOptions(agencySelect(), "Nein");
    await user.selectOptions(shortTermSelect(), "Ja");

    const days = screen.getByLabelText("Wie viele Tage waren Sie im Jahr 2026", { exact: false });
    await user.click(screen.getByRole("button", SAVE));
    expect(await screen.findByText("Bitte geben Sie die Anzahl der Tage ein.")).toBeInTheDocument();

    await user.type(days, "367");
    await user.click(screen.getByRole("button", SAVE));
    expect(await screen.findByText("Bitte geben Sie eine ganze Zahl zwischen 1 und 366 ein.")).toBeInTheDocument();
    expect(mockedSaveAction).not.toHaveBeenCalled();

    mockedSaveAction.mockResolvedValue({ success: true });
    await user.clear(days);
    await user.type(days, "20");
    await user.click(screen.getByRole("button", SAVE));
    await waitFor(() => expect(mockedSaveAction).toHaveBeenCalledTimes(1));
    expect(mockedSaveAction).toHaveBeenCalledWith(
      RESUME_TOKEN_ID,
      expect.objectContaining({ hadShortTermEmploymentThisYear: "yes", shortTermEmploymentDays: "20" }),
      2026,
      SECONDARY_QUESTION_VERSION,
    );
  });

  test("a stale previous-year answer shows a notice and must be answered again", async () => {
    const user = userEvent.setup();
    renderForm({
      initialValues: {
        ...EMPTY_INITIAL_VALUES,
        currentStatus: "job_seeking",
        hasSecondaryEmployment: "no",
        hadTempAgencyEmployment18m: "no",
        // toEmploymentFormValues already blanked the stale answer.
        hadShortTermEmploymentThisYear: "",
      },
      dateContext: { today: "2027-01-02", year: 2027 },
      shortTermAnswerStale: true,
    });

    expect(
      screen.getByText(/bezog sich auf ein vorheriges Kalenderjahr\. Bitte beantworten Sie die Frage für das Jahr 2027 neu\./),
    ).toBeInTheDocument();
    expect(shortTermSelect(2027)).toHaveValue("");

    await user.click(screen.getByRole("button", SAVE));
    expect(
      await screen.findByText("Bitte geben Sie an, ob Sie im Jahr 2027 bereits kurzfristig beschäftigt waren."),
    ).toBeInTheDocument();
    expect(mockedSaveAction).not.toHaveBeenCalled();
  });

  test("year_changed from the server clears the answer, refreshes, and requires a new answer", async () => {
    const user = userEvent.setup();
    mockedSaveAction.mockResolvedValue({
      success: false,
      error: "Das Kalenderjahr hat gewechselt. Bitte beantworten Sie die Frage zur kurzfristigen Beschäftigung für das aktuelle Jahr erneut.",
      code: "year_changed",
    });
    renderForm({ dateContext: { today: "2026-12-31", year: 2026 } });

    await user.selectOptions(currentStatusSelect(), "Arbeitssuchend");
    await user.selectOptions(secondaryEmploymentSelect(), "Nein");
    await user.selectOptions(agencySelect(), "Nein");
    await user.selectOptions(shortTermSelect(), "Ja");
    await user.type(screen.getByLabelText("Wie viele Tage waren Sie im Jahr 2026", { exact: false }), "5");
    await user.click(screen.getByRole("button", SAVE));

    expect(await screen.findByRole("alert")).toHaveTextContent("Das Kalenderjahr hat gewechselt.");
    expect(refreshMock).toHaveBeenCalled();
    expect(pushMock).not.toHaveBeenCalled();
    expect(shortTermSelect()).toHaveValue("");
    expect(screen.queryByLabelText("Wie viele Tage waren Sie im Jahr 2026", { exact: false })).not.toBeInTheDocument();
    expect(screen.getByText(/bezog sich auf ein vorheriges Kalenderjahr/)).toBeInTheDocument();
  });
});

describe("EmploymentForm (T2) — resume restores saved answers", () => {
  test("every saved T2 answer is shown again", () => {
    renderForm({
      initialValues: {
        ...EMPTY_INITIAL_VALUES,
        currentStatus: "employed",
        currentEmployerName: "Beispiel GmbH",
        currentEmploymentType: "part_time",
        hasSecondaryEmployment: "no",
        hadTempAgencyEmployment18m: "yes",
        priorAgencyEmployerName: "ZA AG",
        priorAgencyFrom: "2025-03-01",
        priorAgencyTo: "2025-12-31",
        priorAgencyClientName: "Kunde GmbH",
        hadShortTermEmploymentThisYear: "yes",
        shortTermEmploymentDays: "14",
      },
    });

    expect(currentStatusSelect()).toHaveValue("employed");
    expect(screen.getByLabelText(/^Name des Arbeitgebers\s*\*?$/)).toHaveValue("Beispiel GmbH");
    expect(screen.getByLabelText("Beschäftigungsumfang", { exact: false })).toHaveValue("part_time");
    expect(agencySelect()).toHaveValue("yes");
    expect(screen.getByLabelText("Beschäftigt von", { exact: false })).toHaveValue("2025-03-01");
    expect(screen.getByLabelText("Beschäftigt bis", { exact: false })).toHaveValue("2025-12-31");
    expect(screen.getByLabelText("Kunde / Einsatzbetrieb", { exact: false })).toHaveValue("Kunde GmbH");
    expect(shortTermSelect()).toHaveValue("yes");
    expect(screen.getByLabelText("Wie viele Tage waren Sie im Jahr 2026", { exact: false })).toHaveValue("14");
    expect(screen.queryByText(/vorheriges Kalenderjahr/)).not.toBeInTheDocument();
    expect(screen.queryByText(/hat sich seit Ihrer letzten Angabe verschoben/)).not.toBeInTheDocument();
  });
});

describe("EmploymentForm (T2) — drifted Vorbeschäftigung period requires explicit correction", () => {
  const drifted: EmploymentFormValues = {
    ...EMPTY_INITIAL_VALUES,
    currentStatus: "job_seeking",
    hasSecondaryEmployment: "no",
    hadTempAgencyEmployment18m: "yes",
    priorAgencyEmployerName: "ZA AG",
    priorAgencyFrom: "2024-06-01",
    priorAgencyTo: "2025-01-31",
    priorAgencyClientName: "Kunde GmbH",
    hadShortTermEmploymentThisYear: "no",
  };

  test("the saved Ja and details stay visible; saving is refused until the period is updated, then succeeds as Ja", async () => {
    const user = userEvent.setup();
    mockedSaveAction.mockResolvedValue({ success: true });
    renderForm({ initialValues: drifted, priorAgencyOutsideWindow: true });

    // Never silently converted to Nein.
    expect(agencySelect()).toHaveValue("yes");
    expect(screen.getByLabelText("Name des Personaldienstleistungsunternehmens", { exact: false })).toHaveValue("ZA AG");
    expect(screen.getByLabelText("Beschäftigt bis", { exact: false })).toHaveValue("2025-01-31");

    await user.click(screen.getByRole("button", SAVE));
    expect(await screen.findByText(/Der angegebene Zeitraum liegt davor/)).toBeInTheDocument();
    expect(mockedSaveAction).not.toHaveBeenCalled();

    // Explicit update into the window (window start 06.02.2025).
    fireEvent.change(screen.getByLabelText("Beschäftigt bis", { exact: false }), { target: { value: "2025-03-15" } });
    await user.click(screen.getByRole("button", SAVE));
    await waitFor(() => expect(mockedSaveAction).toHaveBeenCalledTimes(1));
    expect(mockedSaveAction).toHaveBeenCalledWith(
      RESUME_TOKEN_ID,
      expect.objectContaining({ hadTempAgencyEmployment18m: "yes", priorAgencyTo: "2025-03-15" }),
      2026,
      SECONDARY_QUESTION_VERSION,
    );
  });
});

describe("EmploymentForm — Nebenbeschäftigung reconfirmation", () => {
  const NOTICE = /Wir haben diese Frage präzisiert/;
  const oldYes = {
    ...EMPTY_INITIAL_VALUES,
    currentStatus: "job_seeking",
    hasSecondaryEmployment: "",
    secondaryEmploymentType: "mini_job",
    secondaryEmployerName: "Nebenjob GmbH",
  };

  test("an old Ja is shown unanswered with a notice, and cannot be saved without an explicit answer", async () => {
    const user = userEvent.setup();
    renderForm({ initialValues: oldYes, secondaryReconfirmationNeeded: true });

    expect(screen.getByText(NOTICE)).toBeInTheDocument();
    expect(secondaryEmploymentSelect()).toHaveValue("");
    expect(screen.queryByLabelText("Art der bestehenden Beschäftigung", { exact: false })).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", SAVE));
    expect(
      await screen.findByText("Bitte geben Sie an, ob Sie aktuell eine Nebenbeschäftigung ausüben."),
    ).toBeInTheDocument();
    expect(mockedSaveAction).not.toHaveBeenCalled();
  });

  test("answering Ja again removes the notice and asks for the type and employer afresh (the hidden fields were cleared)", async () => {
    const user = userEvent.setup();
    renderForm({ initialValues: oldYes, secondaryReconfirmationNeeded: true });

    await user.selectOptions(secondaryEmploymentSelect(), "Ja");

    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
    expect(screen.getByLabelText("Art der bestehenden Beschäftigung", { exact: false })).toHaveValue("");
  });

  test("answering Nein saves a plain Nein", async () => {
    const user = userEvent.setup();
    mockedSaveAction.mockResolvedValue({ success: true });
    renderForm({ initialValues: oldYes, secondaryReconfirmationNeeded: true });

    await user.selectOptions(secondaryEmploymentSelect(), "Nein");
    await answerT2Questions(user);
    await user.click(screen.getByRole("button", SAVE));

    await waitFor(() => expect(mockedSaveAction).toHaveBeenCalledTimes(1));
    expect(mockedSaveAction.mock.calls[0][1]).toMatchObject({ hasSecondaryEmployment: "no", secondaryEmploymentType: "", secondaryEmployerName: "" });
  });

  test("no reconfirmation needed: no notice", () => {
    renderForm({ initialValues: { ...oldYes, hasSecondaryEmployment: "yes" }, secondaryReconfirmationNeeded: false });
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
    expect(secondaryEmploymentSelect()).toHaveValue("yes");
  });
});

describe("EmploymentForm — wording marker", () => {
  test("every save identifies the form as the revised Nebenbeschäftigung wording", async () => {
    const user = userEvent.setup();
    mockedSaveAction.mockResolvedValue({ success: true });
    renderForm({ initialValues: { ...EMPTY_INITIAL_VALUES, currentStatus: "job_seeking", hasSecondaryEmployment: "" }, secondaryReconfirmationNeeded: true });

    await user.selectOptions(secondaryEmploymentSelect(), "Nein");
    await answerT2Questions(user);
    await user.click(screen.getByRole("button", SAVE));

    await waitFor(() => expect(mockedSaveAction).toHaveBeenCalledTimes(1));
    const call = mockedSaveAction.mock.calls[0];
    expect(call[1]).toMatchObject({ hasSecondaryEmployment: "no" });
    expect(call[3]).toBe(SECONDARY_QUESTION_VERSION);
  });
});

