// @vitest-environment jsdom
import { describe, expect, test, vi } from "vitest";
import { render, screen, waitFor, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AdditionalInfoForm } from "@/components/onboarding/additional-info-form";
import { saveAdditionalInfoAction } from "@/app/onboarding/[resumeTokenId]/additional-info/actions";
import type { AdditionalInfoFormValues } from "@/lib/onboarding/additional-info-schema";
import type { DocumentRequirementRecord } from "@/lib/applicants/document-service";

vi.mock("@/app/onboarding/[resumeTokenId]/additional-info/actions", () => ({
  saveAdditionalInfoAction: vi.fn(),
}));

const pushMock = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: pushMock, refresh: vi.fn() }),
}));

// Isolates AdditionalInfoForm from DocumentUploadRow's own upload
// machinery (Server Actions, XHR, Storage, and its own Jetzt/Später
// choice gate) — same convention already established in
// employment-form.test.tsx for the school/university certificate
// upload. Only the props AdditionalInfoForm passes to it matter here.
vi.mock("@/components/onboarding/document-upload-row", () => ({
  DocumentUploadRow: (props: { requirement: DocumentRequirementRecord; readOnly: boolean }) => (
    <div
      data-testid="document-upload-row"
      data-requirement-type={props.requirement.documentType}
      data-read-only={String(props.readOnly)}
    />
  ),
}));

const mockedSaveAction = vi.mocked(saveAdditionalInfoAction);

const RESUME_TOKEN_ID = "55555555-5555-4555-8555-555555555555";

const EMPTY_INITIAL_VALUES: AdditionalInfoFormValues = {
  insuranceType: "",
  insuranceStatus: "",
  providerName: "",
  residencePermitValidUntil: "",
  workPermitValidUntil: "",
};

function permitRequirement(
  documentType: "residence_permit" | "work_permit",
  overrides: Partial<DocumentRequirementRecord> = {},
): DocumentRequirementRecord {
  return {
    id: `req-${documentType}`,
    documentType,
    isRequired: false,
    reason: null,
    dueAt: null,
    satisfiedAt: null,
    maxFiles: 2,
    openForPostSubmissionReupload: false,
    ...overrides,
  };
}

function renderForm(
  isEuCitizen: boolean | null,
  overrides: Partial<{
    initialValues: AdditionalInfoFormValues;
    residencePermitRequirement: DocumentRequirementRecord | null;
    workPermitRequirement: DocumentRequirementRecord | null;
    permitDocumentsLoadFailed: boolean;
    permitDocumentsReadOnly: boolean;
  }> = {},
) {
  return render(
    <AdditionalInfoForm
      resumeTokenId={RESUME_TOKEN_ID}
      initialValues={overrides.initialValues ?? EMPTY_INITIAL_VALUES}
      isEuCitizen={isEuCitizen}
      residencePermitRequirement={overrides.residencePermitRequirement ?? null}
      residencePermitDocuments={[]}
      workPermitRequirement={overrides.workPermitRequirement ?? null}
      workPermitDocuments={[]}
      permitDocumentsLoadFailed={overrides.permitDocumentsLoadFailed ?? false}
      permitDocumentsReadOnly={overrides.permitDocumentsReadOnly ?? false}
    />,
  );
}

async function fillInsurance(user: ReturnType<typeof userEvent.setup>) {
  await user.selectOptions(
    screen.getByLabelText("Versicherungsart", { exact: false }),
    "Gesetzlich versichert",
  );
  await user.selectOptions(
    screen.getByLabelText("Versicherungsstatus", { exact: false }),
    "Selbst versichert",
  );
  await user.type(screen.getByLabelText("Name der Krankenkasse", { exact: false }), "AOK");
}

describe("AdditionalInfoForm — EU applicant (isEuCitizen=true)", () => {
  test("no EU question is ever rendered, for any state", () => {
    renderForm(true);

    expect(screen.queryByText(/EU-Bürger/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/EU-Bürger/i)).not.toBeInTheDocument();
  });

  test("no residence/work permit controls render at all — no date fields, no upload rows", () => {
    renderForm(true, {
      residencePermitRequirement: permitRequirement("residence_permit"),
      workPermitRequirement: permitRequirement("work_permit"),
    });

    expect(
      screen.queryByLabelText("Aufenthaltstitel gültig bis", { exact: false }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByLabelText("Arbeitserlaubnis gültig bis", { exact: false }),
    ).not.toBeInTheDocument();
    expect(screen.queryAllByTestId("document-upload-row")).toHaveLength(0);
  });

  test("the old yes/no permit questions no longer exist anywhere", () => {
    renderForm(true);

    expect(
      screen.queryByLabelText("Besitzen Sie einen gültigen Aufenthaltstitel?", { exact: false }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByLabelText("Besitzen Sie eine gültige Arbeitserlaubnis?", { exact: false }),
    ).not.toBeInTheDocument();
  });

  test("insurance controls are visible", () => {
    renderForm(true);

    expect(screen.getByLabelText("Versicherungsart", { exact: false })).toBeInTheDocument();
    expect(screen.getByLabelText("Versicherungsstatus", { exact: false })).toBeInTheDocument();
    expect(screen.getByLabelText("Name der Krankenkasse", { exact: false })).toBeInTheDocument();
  });

  test("permit dates are forced absent (empty) from the submitted payload", async () => {
    const user = userEvent.setup();
    mockedSaveAction.mockResolvedValue({ success: true });
    renderForm(true, {
      initialValues: {
        ...EMPTY_INITIAL_VALUES,
        residencePermitValidUntil: "2027-01-01",
        workPermitValidUntil: "2028-01-01",
      },
    });

    await fillInsurance(user);
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    await waitFor(() => expect(mockedSaveAction).toHaveBeenCalledTimes(1));
    expect(mockedSaveAction).toHaveBeenCalledWith(
      RESUME_TOKEN_ID,
      expect.objectContaining({
        residencePermitValidUntil: "",
        workPermitValidUntil: "",
      }),
    );
  });
});

describe("AdditionalInfoForm — non-EU applicant (isEuCitizen=false)", () => {
  test("both permit date fields render, both optional — form submits without either", async () => {
    const user = userEvent.setup();
    mockedSaveAction.mockResolvedValue({ success: true });
    renderForm(false);

    expect(screen.getByLabelText("Aufenthaltstitel gültig bis", { exact: false })).toBeInTheDocument();
    expect(screen.getByLabelText("Arbeitserlaubnis gültig bis", { exact: false })).toBeInTheDocument();

    await fillInsurance(user);
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    await waitFor(() => expect(mockedSaveAction).toHaveBeenCalledTimes(1));
    expect(mockedSaveAction).toHaveBeenCalledWith(
      RESUME_TOKEN_ID,
      expect.objectContaining({ residencePermitValidUntil: "", workPermitValidUntil: "" }),
    );
  });

  test("supplied permit dates are preserved in the submitted payload", async () => {
    const user = userEvent.setup();
    mockedSaveAction.mockResolvedValue({ success: true });
    renderForm(false);

    await fillInsurance(user);
    fireEvent.change(screen.getByLabelText("Aufenthaltstitel gültig bis", { exact: false }), {
      target: { value: "2027-06-01" },
    });
    fireEvent.change(screen.getByLabelText("Arbeitserlaubnis gültig bis", { exact: false }), {
      target: { value: "2028-09-15" },
    });
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    await waitFor(() => expect(mockedSaveAction).toHaveBeenCalledTimes(1));
    expect(mockedSaveAction).toHaveBeenCalledWith(
      RESUME_TOKEN_ID,
      expect.objectContaining({
        residencePermitValidUntil: "2027-06-01",
        workPermitValidUntil: "2028-09-15",
      }),
    );
  });

  test("insurance controls are visible", () => {
    renderForm(false);

    expect(screen.getByLabelText("Versicherungsart", { exact: false })).toBeInTheDocument();
    expect(screen.getByLabelText("Versicherungsstatus", { exact: false })).toBeInTheDocument();
  });

  test("both permit upload rows render when their requirements are provided", () => {
    renderForm(false, {
      residencePermitRequirement: permitRequirement("residence_permit"),
      workPermitRequirement: permitRequirement("work_permit"),
    });

    const rows = screen.getAllByTestId("document-upload-row");
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.dataset.requirementType).sort()).toEqual([
      "residence_permit",
      "work_permit",
    ]);
  });

  test("no upload row renders for a permit whose requirement is null (not yet seeded)", () => {
    renderForm(false, { residencePermitRequirement: permitRequirement("residence_permit") });

    const rows = screen.getAllByTestId("document-upload-row");
    expect(rows).toHaveLength(1);
    expect(rows[0].dataset.requirementType).toBe("residence_permit");
  });

  test("permitDocumentsReadOnly is forwarded to both upload rows", () => {
    renderForm(false, {
      residencePermitRequirement: permitRequirement("residence_permit"),
      workPermitRequirement: permitRequirement("work_permit"),
      permitDocumentsReadOnly: true,
    });

    for (const row of screen.getAllByTestId("document-upload-row")) {
      expect(row.dataset.readOnly).toBe("true");
    }
  });

  test("a permit-documents load failure shows a fallback notice instead of the upload rows", () => {
    renderForm(false, {
      residencePermitRequirement: permitRequirement("residence_permit"),
      workPermitRequirement: permitRequirement("work_permit"),
      permitDocumentsLoadFailed: true,
    });

    expect(screen.queryAllByTestId("document-upload-row")).toHaveLength(0);
    expect(
      screen.getAllByText("Der Upload ist aktuell nicht verfügbar. Bitte versuchen Sie es später erneut.").length,
    ).toBeGreaterThan(0);
  });

  test("correct payload: insurance and permit dates all reach the action as typed", async () => {
    const user = userEvent.setup();
    mockedSaveAction.mockResolvedValue({ success: true });
    renderForm(false);

    await fillInsurance(user);
    fireEvent.change(screen.getByLabelText("Aufenthaltstitel gültig bis", { exact: false }), {
      target: { value: "2027-01-01" },
    });
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    await waitFor(() => expect(mockedSaveAction).toHaveBeenCalledTimes(1));
    expect(mockedSaveAction).toHaveBeenCalledWith(RESUME_TOKEN_ID, {
      insuranceType: "gesetzlich",
      insuranceStatus: "self",
      providerName: "AOK",
      residencePermitValidUntil: "2027-01-01",
      workPermitValidUntil: "",
    });
  });
});

describe("AdditionalInfoForm — undetermined EU status (isEuCitizen=null)", () => {
  test("renders a neutral blocking message and no save form", () => {
    renderForm(null);

    expect(
      screen.getByText("Bitte ergänzen Sie zuerst Ihre Staatsangehörigkeit unter „Persönliche Angaben“."),
    ).toBeInTheDocument();
    expect(screen.queryByLabelText("Versicherungsart", { exact: false })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Speichern und weiter" })).not.toBeInTheDocument();
    expect(document.querySelector("form")).not.toBeInTheDocument();
  });

  test("renders a link back to Personal Data", () => {
    renderForm(null);

    expect(screen.getByRole("link", { name: "Zu den Persönlichen Angaben" })).toHaveAttribute(
      "href",
      `/onboarding/${RESUME_TOKEN_ID}/personal-data`,
    );
  });
});

describe("AdditionalInfoForm — insurance options", () => {
  test("insurance type offers gesetzlich and privat", () => {
    renderForm(true);

    const select = screen.getByLabelText("Versicherungsart", { exact: false }) as HTMLSelectElement;
    const labels = Array.from(select.options)
      .map((option) => option.textContent)
      .filter((text) => text !== "Bitte wählen");

    expect(labels).toEqual(["Gesetzlich versichert", "Privat versichert"]);
  });

  test("insurance status offers selbst and familienversichert", () => {
    renderForm(true);

    const select = screen.getByLabelText("Versicherungsstatus", { exact: false }) as HTMLSelectElement;
    const labels = Array.from(select.options)
      .map((option) => option.textContent)
      .filter((text) => text !== "Bitte wählen");

    expect(labels).toEqual(["Selbst versichert", "Familienversichert"]);
  });

  test("provider name is required", async () => {
    const user = userEvent.setup();
    renderForm(true);

    await user.selectOptions(
      screen.getByLabelText("Versicherungsart", { exact: false }),
      "Privat versichert",
    );
    await user.selectOptions(
      screen.getByLabelText("Versicherungsstatus", { exact: false }),
      "Familienversichert",
    );
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    expect(
      await screen.findByText("Bitte geben Sie den Namen Ihrer Krankenkasse ein."),
    ).toBeInTheDocument();
    expect(mockedSaveAction).not.toHaveBeenCalled();
  });

  test("valid insurance combinations submit successfully", async () => {
    const user = userEvent.setup();
    mockedSaveAction.mockResolvedValue({ success: true });
    renderForm(true);

    await user.selectOptions(
      screen.getByLabelText("Versicherungsart", { exact: false }),
      "Privat versichert",
    );
    await user.selectOptions(
      screen.getByLabelText("Versicherungsstatus", { exact: false }),
      "Familienversichert",
    );
    await user.type(screen.getByLabelText("Name der Krankenkasse", { exact: false }), "Barmer");
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    await waitFor(() => expect(mockedSaveAction).toHaveBeenCalledTimes(1));
    expect(mockedSaveAction).toHaveBeenCalledWith(
      RESUME_TOKEN_ID,
      expect.objectContaining({ insuranceType: "privat", insuranceStatus: "family" }),
    );
  });

  test("no emergency-contact section or fields render anywhere", () => {
    renderForm(false);

    expect(screen.queryByText(/Notfallkontakt/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/Notfall/i)).not.toBeInTheDocument();
  });

  test("no applicant-controlled EU field exists in the non-EU branch either", () => {
    renderForm(false);

    expect(screen.queryByText(/EU-Bürger/i)).not.toBeInTheDocument();
  });
});

describe("AdditionalInfoForm — action states and accessibility", () => {
  test("server error renders with role=alert", async () => {
    const user = userEvent.setup();
    mockedSaveAction.mockResolvedValue({
      success: false,
      error: "Bei der Verarbeitung Ihrer Anfrage ist ein Fehler aufgetreten. Bitte versuchen Sie es später erneut.",
    });
    renderForm(true);

    await fillInsurance(user);
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "Bei der Verarbeitung Ihrer Anfrage ist ein Fehler aufgetreten. Bitte versuchen Sie es später erneut.",
    );
  });

  test("on success, shows the save confirmation and navigates to the documents step", async () => {
    const user = userEvent.setup();
    mockedSaveAction.mockResolvedValue({ success: true });
    renderForm(true);

    await fillInsurance(user);
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    const status = await screen.findByRole("status");
    expect(status).toHaveTextContent("Ihre Angaben wurden gespeichert.");
    await waitFor(() =>
      expect(pushMock).toHaveBeenCalledWith(`/onboarding/${RESUME_TOKEN_ID}/documents`),
    );
  });

  test("submit button is disabled while the action is pending", async () => {
    const user = userEvent.setup();
    let resolveAction!: (value: { success: true }) => void;
    mockedSaveAction.mockImplementation(() => new Promise((resolve) => { resolveAction = resolve; }));
    renderForm(true);

    await fillInsurance(user);
    const submitButton = screen.getByRole("button", { name: "Speichern und weiter" });
    await user.click(submitButton);

    await waitFor(() => expect(submitButton).toBeDisabled());
    resolveAction({ success: true });
    await waitFor(() => expect(submitButton).not.toBeDisabled());
  });

  test("accessibility wiring: aria-invalid/aria-describedby on a validation error", async () => {
    const user = userEvent.setup();
    renderForm(true);

    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    const providerInput = await screen.findByLabelText("Name der Krankenkasse", { exact: false });
    await waitFor(() => expect(providerInput).toHaveAttribute("aria-invalid", "true"));

    const describedBy = providerInput.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy!)).toHaveTextContent(
      "Bitte geben Sie den Namen Ihrer Krankenkasse ein.",
    );
  });
});
