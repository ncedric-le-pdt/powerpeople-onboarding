// @vitest-environment jsdom
import { describe, expect, test, vi } from "vitest";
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
  apprenticeshipCompanyName: "",
};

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
    ...overrides,
  };
}

function renderForm(
  overrides: Partial<{
    initialValues: EmploymentFormValues;
    certificateRequirement: DocumentRequirementRecord | null;
    certificateLoadFailed: boolean;
    certificateReadOnly: boolean;
  }> = {},
) {
  return render(
    <EmploymentForm
      resumeTokenId={RESUME_TOKEN_ID}
      initialValues={overrides.initialValues ?? EMPTY_INITIAL_VALUES}
      certificateRequirement={overrides.certificateRequirement ?? null}
      certificateDocuments={[]}
      certificateLoadFailed={overrides.certificateLoadFailed ?? false}
      certificateReadOnly={overrides.certificateReadOnly ?? false}
    />,
  );
}

function currentStatusSelect() {
  return screen.getByLabelText("Aktueller Status", { exact: false });
}

describe("EmploymentForm — current status and its conditional fields", () => {
  test("current status is required", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    expect(
      await screen.findByText("Bitte wählen Sie Ihren aktuellen Status aus."),
    ).toBeInTheDocument();
    expect(mockedSaveAction).not.toHaveBeenCalled();
  });

  test.each([
    ["employed", "Beschäftigt"],
    ["job_seeking", "Arbeitssuchend"],
    ["school_student", "Schüler/in"],
    ["university_student", "Student/in"],
  ])("accepts currentStatus=%s without any extra required field", async (_value, label) => {
    const user = userEvent.setup();
    mockedSaveAction.mockResolvedValue({ success: true });
    renderForm();

    await user.selectOptions(currentStatusSelect(), label);
    await user.selectOptions(
      screen.getByLabelText("beschäftigt", { exact: false }),
      "Nein",
    );
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    await waitFor(() => expect(mockedSaveAction).toHaveBeenCalledTimes(1));
  });

  test("currentStatus=other reveals and requires 'Sonstiger Status'", async () => {
    const user = userEvent.setup();
    renderForm();

    expect(screen.queryByLabelText("Sonstiger Status", { exact: false })).not.toBeInTheDocument();

    await user.selectOptions(currentStatusSelect(), "Sonstiges");
    expect(screen.getByLabelText("Sonstiger Status", { exact: false })).toBeInTheDocument();

    await user.selectOptions(screen.getByLabelText("beschäftigt", { exact: false }), "Nein");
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

    await user.selectOptions(screen.getByLabelText("beschäftigt", { exact: false }), "Nein");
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

    await user.selectOptions(currentStatusSelect(), "Beschäftigt");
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

    await user.selectOptions(currentStatusSelect(), "Beschäftigt");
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

    await user.selectOptions(currentStatusSelect(), "Beschäftigt");
    await user.selectOptions(screen.getByLabelText("beschäftigt", { exact: false }), "Nein");
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    await waitFor(() => expect(mockedSaveAction).toHaveBeenCalledTimes(1));
    expect(mockedSaveAction).toHaveBeenCalledWith(
      RESUME_TOKEN_ID,
      expect.objectContaining({ desiredStartDate: "" }),
    );
  });

  test("a past desired start date is rejected", async () => {
    const user = userEvent.setup();
    renderForm();

    fireEvent.change(screen.getByLabelText("Frühestmöglicher Eintrittstermin", { exact: false }), {
      target: { value: "2020-01-01" },
    });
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

    await user.selectOptions(currentStatusSelect(), "Beschäftigt");
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    expect(
      await screen.findByText(
        "Bitte geben Sie an, ob Sie bereits beschäftigt sind oder eine weitere Nebenbeschäftigung ausüben.",
      ),
    ).toBeInTheDocument();
    expect(mockedSaveAction).not.toHaveBeenCalled();
  });

  test("'Nein' hides the dependent employment-type field", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.selectOptions(screen.getByLabelText("beschäftigt", { exact: false }), "Ja");
    expect(
      screen.getByLabelText("Art der bestehenden Beschäftigung", { exact: false }),
    ).toBeInTheDocument();

    await user.selectOptions(screen.getByLabelText("beschäftigt", { exact: false }), "Nein");
    expect(
      screen.queryByLabelText("Art der bestehenden Beschäftigung", { exact: false }),
    ).not.toBeInTheDocument();
  });

  test("'Ja' reveals the employment-type field, required", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.selectOptions(currentStatusSelect(), "Beschäftigt");
    await user.selectOptions(screen.getByLabelText("beschäftigt", { exact: false }), "Ja");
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
    ["full_time", "Vollzeit"],
    ["other", "Sonstiges"],
  ])("secondary employment type option %s (%s) is selectable", async (value, label) => {
    const user = userEvent.setup();
    mockedSaveAction.mockResolvedValue({ success: true });
    renderForm();

    await user.selectOptions(currentStatusSelect(), "Beschäftigt");
    await user.selectOptions(screen.getByLabelText("beschäftigt", { exact: false }), "Ja");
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

    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    await waitFor(() => expect(mockedSaveAction).toHaveBeenCalledTimes(1));
    expect(mockedSaveAction).toHaveBeenCalledWith(
      RESUME_TOKEN_ID,
      expect.objectContaining({ secondaryEmploymentType: value }),
    );
  });

  test("secondary employment type=other reveals and requires an explanation", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.selectOptions(currentStatusSelect(), "Beschäftigt");
    await user.selectOptions(screen.getByLabelText("beschäftigt", { exact: false }), "Ja");
    await user.selectOptions(
      screen.getByLabelText("Art der bestehenden Beschäftigung", { exact: false }),
      "Sonstiges",
    );
    expect(
      screen.getByLabelText("Sonstige Beschäftigungsart", { exact: false }),
    ).toBeInTheDocument();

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

    await user.selectOptions(currentStatusSelect(), "Beschäftigt");
    await user.selectOptions(screen.getByLabelText("beschäftigt", { exact: false }), "Ja");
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

    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    await waitFor(() => expect(mockedSaveAction).toHaveBeenCalledTimes(1));
    expect(mockedSaveAction).toHaveBeenCalledWith(
      RESUME_TOKEN_ID,
      expect.objectContaining({ secondaryEmploymentType: "mini_job", secondaryEmploymentOther: "" }),
    );
  });
});

describe("EmploymentForm — obsolete fields never render", () => {
  test("preferred employment type, weekly hours, and employment priority are never rendered", () => {
    renderForm();

    expect(screen.queryByLabelText(/Art der Beschäftigung/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/Wochenstunden/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/Haupt- oder Nebenbeschäftigung/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Vollzeit/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Hauptbeschäftigung/i)).not.toBeInTheDocument();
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

  test("a failed persist does not call router.refresh and does not crash", async () => {
    mockedPersistCurrentStatusAction.mockResolvedValue({
      success: false,
      error: "Bei der Verarbeitung Ihrer Anfrage ist ein Fehler aufgetreten. Bitte versuchen Sie es später erneut.",
    });
    renderForm({
      initialValues: { ...EMPTY_INITIAL_VALUES, currentStatus: "school_student" },
      certificateRequirement: null,
    });

    // Not asserting an exact call count: React StrictMode (Next.js
    // default in development) intentionally mounts every effect twice,
    // so this idempotent persist may legitimately fire once or twice —
    // what matters here is that a failure never calls router.refresh.
    await waitFor(() => expect(mockedPersistCurrentStatusAction).toHaveBeenCalled());
    expect(refreshMock).not.toHaveBeenCalled();
    expect(screen.getByText("Der Upload wird vorbereitet …")).toBeInTheDocument();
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

    await user.selectOptions(currentStatusSelect(), "Beschäftigt");
    await user.selectOptions(screen.getByLabelText("beschäftigt", { exact: false }), "Nein");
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

    await user.selectOptions(currentStatusSelect(), "Beschäftigt");
    await user.selectOptions(screen.getByLabelText("beschäftigt", { exact: false }), "Nein");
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

    await user.selectOptions(currentStatusSelect(), "Beschäftigt");
    await user.selectOptions(screen.getByLabelText("beschäftigt", { exact: false }), "Nein");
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

    const statusSelect = await screen.findByLabelText("Aktueller Status", { exact: false });
    await waitFor(() => expect(statusSelect).toHaveAttribute("aria-invalid", "true"));

    const describedBy = statusSelect.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy!)).toHaveTextContent(
      "Bitte wählen Sie Ihren aktuellen Status aus.",
    );
  });
});
