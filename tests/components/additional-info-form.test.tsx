// @vitest-environment jsdom
import { describe, expect, test, vi } from "vitest";
import { render, screen, waitFor, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AdditionalInfoForm } from "@/components/onboarding/additional-info-form";
import { saveAdditionalInfoAction } from "@/app/onboarding/[resumeTokenId]/additional-info/actions";
import type { AdditionalInfoFormValues } from "@/lib/onboarding/additional-info-schema";

vi.mock("@/app/onboarding/[resumeTokenId]/additional-info/actions", () => ({
  saveAdditionalInfoAction: vi.fn(),
}));

const pushMock = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: pushMock, refresh: vi.fn() }),
}));

const mockedSaveAction = vi.mocked(saveAdditionalInfoAction);

const RESUME_TOKEN_ID = "55555555-5555-4555-8555-555555555555";

const EMPTY_INITIAL_VALUES: AdditionalInfoFormValues = {
  insuranceType: "",
  insuranceStatus: "",
  providerName: "",
  hasResidencePermit: "",
  hasWorkPermit: "",
  permitValidUntil: "",
};

function renderForm(
  isEuCitizen: boolean | null,
  initialValues: AdditionalInfoFormValues = EMPTY_INITIAL_VALUES,
) {
  return render(
    <AdditionalInfoForm
      resumeTokenId={RESUME_TOKEN_ID}
      initialValues={initialValues}
      isEuCitizen={isEuCitizen}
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

  test("no residence/work permit controls render", () => {
    renderForm(true);

    expect(
      screen.queryByLabelText("Besitzen Sie einen gültigen Aufenthaltstitel?", { exact: false }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByLabelText("Besitzen Sie eine gültige Arbeitserlaubnis?", { exact: false }),
    ).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Gültig bis", { exact: false })).not.toBeInTheDocument();
  });

  test("insurance controls are visible", () => {
    renderForm(true);

    expect(screen.getByLabelText("Versicherungsart", { exact: false })).toBeInTheDocument();
    expect(screen.getByLabelText("Versicherungsstatus", { exact: false })).toBeInTheDocument();
    expect(screen.getByLabelText("Name der Krankenkasse", { exact: false })).toBeInTheDocument();
  });

  test("permit values are forced absent (empty) from the submitted payload", async () => {
    const user = userEvent.setup();
    mockedSaveAction.mockResolvedValue({ success: true });
    renderForm(true, {
      ...EMPTY_INITIAL_VALUES,
      hasResidencePermit: "yes",
      hasWorkPermit: "yes",
      permitValidUntil: "2027-01-01",
    });

    await fillInsurance(user);
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    await waitFor(() => expect(mockedSaveAction).toHaveBeenCalledTimes(1));
    expect(mockedSaveAction).toHaveBeenCalledWith(
      RESUME_TOKEN_ID,
      expect.objectContaining({
        hasResidencePermit: "",
        hasWorkPermit: "",
        permitValidUntil: "",
      }),
    );
  });
});

describe("AdditionalInfoForm — non-EU applicant (isEuCitizen=false)", () => {
  test("the residence-permit answer is required", async () => {
    const user = userEvent.setup();
    renderForm(false);

    await fillInsurance(user);
    await user.selectOptions(
      screen.getByLabelText("Besitzen Sie eine gültige Arbeitserlaubnis?", { exact: false }),
      "Nein",
    );
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    expect(
      await screen.findByText("Bitte geben Sie an, ob Sie einen Aufenthaltstitel besitzen."),
    ).toBeInTheDocument();
    expect(mockedSaveAction).not.toHaveBeenCalled();
  });

  test("the work-permit answer is required", async () => {
    const user = userEvent.setup();
    renderForm(false);

    await fillInsurance(user);
    await user.selectOptions(
      screen.getByLabelText("Besitzen Sie einen gültigen Aufenthaltstitel?", { exact: false }),
      "Nein",
    );
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    expect(
      await screen.findByText("Bitte geben Sie an, ob Sie eine Arbeitserlaubnis besitzen."),
    ).toBeInTheDocument();
    expect(mockedSaveAction).not.toHaveBeenCalled();
  });

  test("permit-expiry date is optional — form submits without it", async () => {
    const user = userEvent.setup();
    mockedSaveAction.mockResolvedValue({ success: true });
    renderForm(false);

    await fillInsurance(user);
    await user.selectOptions(
      screen.getByLabelText("Besitzen Sie einen gültigen Aufenthaltstitel?", { exact: false }),
      "Ja",
    );
    await user.selectOptions(
      screen.getByLabelText("Besitzen Sie eine gültige Arbeitserlaubnis?", { exact: false }),
      "Nein",
    );
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    await waitFor(() => expect(mockedSaveAction).toHaveBeenCalledTimes(1));
    expect(mockedSaveAction).toHaveBeenCalledWith(
      RESUME_TOKEN_ID,
      expect.objectContaining({ permitValidUntil: "" }),
    );
  });

  test("a supplied permit-expiry date is preserved in the submitted payload", async () => {
    const user = userEvent.setup();
    mockedSaveAction.mockResolvedValue({ success: true });
    renderForm(false);

    await fillInsurance(user);
    await user.selectOptions(
      screen.getByLabelText("Besitzen Sie einen gültigen Aufenthaltstitel?", { exact: false }),
      "Ja",
    );
    await user.selectOptions(
      screen.getByLabelText("Besitzen Sie eine gültige Arbeitserlaubnis?", { exact: false }),
      "Ja",
    );
    fireEvent.change(screen.getByLabelText("Gültig bis", { exact: false }), {
      target: { value: "2027-06-01" },
    });
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    await waitFor(() => expect(mockedSaveAction).toHaveBeenCalledTimes(1));
    expect(mockedSaveAction).toHaveBeenCalledWith(
      RESUME_TOKEN_ID,
      expect.objectContaining({ permitValidUntil: "2027-06-01" }),
    );
  });

  test("insurance controls are visible", () => {
    renderForm(false);

    expect(screen.getByLabelText("Versicherungsart", { exact: false })).toBeInTheDocument();
    expect(screen.getByLabelText("Versicherungsstatus", { exact: false })).toBeInTheDocument();
  });

  test("correct payload conversion: yes/no answers reach the action as typed", async () => {
    const user = userEvent.setup();
    mockedSaveAction.mockResolvedValue({ success: true });
    renderForm(false);

    await fillInsurance(user);
    await user.selectOptions(
      screen.getByLabelText("Besitzen Sie einen gültigen Aufenthaltstitel?", { exact: false }),
      "Ja",
    );
    await user.selectOptions(
      screen.getByLabelText("Besitzen Sie eine gültige Arbeitserlaubnis?", { exact: false }),
      "Nein",
    );
    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    await waitFor(() => expect(mockedSaveAction).toHaveBeenCalledTimes(1));
    expect(mockedSaveAction).toHaveBeenCalledWith(RESUME_TOKEN_ID, {
      insuranceType: "gesetzlich",
      insuranceStatus: "self",
      providerName: "AOK",
      hasResidencePermit: "yes",
      hasWorkPermit: "no",
      permitValidUntil: "",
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
