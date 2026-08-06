// @vitest-environment jsdom
import { describe, expect, test, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StartForm } from "@/components/start-form";
import { startOnboardingAction } from "@/app/start/actions";

// app/start/actions.ts is mocked at its module boundary (not stubbed by
// loosening any guard) — the real module transitively imports
// "server-only" and Next-only request APIs that only work inside a real
// Next.js request, exactly as already established in
// start-mode-switcher.test.tsx.
vi.mock("@/app/start/actions", () => ({
  startOnboardingAction: vi.fn(),
  requestApplicantRecoveryAction: vi.fn(),
}));

const mockedStartAction = vi.mocked(startOnboardingAction);

describe("StartForm", () => {
  test("renders email and phone fields", () => {
    render(<StartForm />);

    expect(screen.getByLabelText("E-Mail-Adresse")).toBeInTheDocument();
    expect(screen.getByLabelText("Telefonnummer")).toBeInTheDocument();
  });

  test("renders correct labels and input types", () => {
    render(<StartForm />);

    const emailInput = screen.getByLabelText("E-Mail-Adresse");
    const phoneInput = screen.getByLabelText("Telefonnummer");

    expect(emailInput).toHaveAttribute("type", "email");
    expect(phoneInput).toHaveAttribute("type", "tel");
    // Both fields are required by startFormSchema, but StartForm does not
    // pass Input's `required` prop on either field — unlike every other
    // onboarding step form (PersonalDataForm, AddressForm, ...), so no
    // visible "*" indicator or aria-required is rendered here. This is
    // the actual, current behavior (see the final report's discrepancy
    // note) — asserted as-is, not as a desired outcome.
    expect(emailInput).not.toHaveAttribute("aria-required");
    expect(phoneInput).not.toHaveAttribute("aria-required");
  });

  test("valid input calls the mocked start action exactly once", async () => {
    const user = userEvent.setup();
    mockedStartAction.mockResolvedValue({ error: "" } as never);
    render(<StartForm />);

    await user.type(screen.getByLabelText("E-Mail-Adresse"), "applicant@example.invalid");
    await user.type(screen.getByLabelText("Telefonnummer"), "+49 151 23456789");
    await user.click(screen.getByRole("button", { name: "Weiter" }));

    await waitFor(() => expect(mockedStartAction).toHaveBeenCalledTimes(1));
  });

  test("payload matches exactly what was typed, with no normalization beyond startFormSchema itself", async () => {
    const user = userEvent.setup();
    mockedStartAction.mockResolvedValue({ error: "" } as never);
    render(<StartForm />);

    await user.type(screen.getByLabelText("E-Mail-Adresse"), "Applicant@Example.Invalid");
    await user.type(screen.getByLabelText("Telefonnummer"), "+49 (151) 234-56789");
    await user.click(screen.getByRole("button", { name: "Weiter" }));

    await waitFor(() => expect(mockedStartAction).toHaveBeenCalledTimes(1));
    expect(mockedStartAction).toHaveBeenCalledWith({
      email: "Applicant@Example.Invalid",
      phone: "+49 (151) 234-56789",
    });
  });

  test("empty email shows the required error and does not call the action", async () => {
    const user = userEvent.setup();
    render(<StartForm />);

    await user.type(screen.getByLabelText("Telefonnummer"), "+49 151 23456789");
    await user.click(screen.getByRole("button", { name: "Weiter" }));

    expect(await screen.findByText("E-Mail-Adresse ist erforderlich.")).toBeInTheDocument();
    expect(mockedStartAction).not.toHaveBeenCalled();
  });

  test("malformed email shows the format error and does not call the action", async () => {
    const user = userEvent.setup();
    render(<StartForm />);

    await user.type(screen.getByLabelText("E-Mail-Adresse"), "not-an-email");
    await user.type(screen.getByLabelText("Telefonnummer"), "+49 151 23456789");
    await user.click(screen.getByRole("button", { name: "Weiter" }));

    expect(
      await screen.findByText("Bitte geben Sie eine gültige E-Mail-Adresse ein."),
    ).toBeInTheDocument();
    expect(mockedStartAction).not.toHaveBeenCalled();
  });

  test("invalid phone shows the format error and does not call the action", async () => {
    const user = userEvent.setup();
    render(<StartForm />);

    await user.type(screen.getByLabelText("E-Mail-Adresse"), "applicant@example.invalid");
    await user.type(screen.getByLabelText("Telefonnummer"), "call me maybe");
    await user.click(screen.getByRole("button", { name: "Weiter" }));

    expect(
      await screen.findByText("Bitte geben Sie eine gültige Telefonnummer ein."),
    ).toBeInTheDocument();
    expect(mockedStartAction).not.toHaveBeenCalled();
  });

  test("server error renders with role=alert", async () => {
    const user = userEvent.setup();
    mockedStartAction.mockResolvedValue({ error: "Dieser Server hat leider ein Problem." } as never);
    render(<StartForm />);

    await user.type(screen.getByLabelText("E-Mail-Adresse"), "applicant@example.invalid");
    await user.type(screen.getByLabelText("Telefonnummer"), "+49 151 23456789");
    await user.click(screen.getByRole("button", { name: "Weiter" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Dieser Server hat leider ein Problem.");
  });

  test("submit button is disabled while the action is pending", async () => {
    const user = userEvent.setup();
    let resolveAction!: (value: { error: string }) => void;
    mockedStartAction.mockImplementation(
      () => new Promise((resolve) => { resolveAction = resolve; }),
    );
    render(<StartForm />);

    await user.type(screen.getByLabelText("E-Mail-Adresse"), "applicant@example.invalid");
    await user.type(screen.getByLabelText("Telefonnummer"), "+49 151 23456789");

    const submitButton = screen.getByRole("button", { name: "Weiter" });
    expect(submitButton).not.toBeDisabled();

    await user.click(submitButton);
    await waitFor(() => expect(submitButton).toBeDisabled());

    resolveAction({ error: "" });
    await waitFor(() => expect(submitButton).not.toBeDisabled());
  });

  test("successful result shows no error and defers navigation to the server action's own redirect", async () => {
    const user = userEvent.setup();
    // The real action never returns on success — it calls next/navigation
    // redirect() itself, server-side. StartForm has no router and does
    // not navigate client-side; it only ever reacts to an `error` key.
    mockedStartAction.mockResolvedValue(undefined as never);
    render(<StartForm />);

    await user.type(screen.getByLabelText("E-Mail-Adresse"), "applicant@example.invalid");
    await user.type(screen.getByLabelText("Telefonnummer"), "+49 151 23456789");
    await user.click(screen.getByRole("button", { name: "Weiter" }));

    await waitFor(() => expect(mockedStartAction).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  test("never renders applicant IDs, tokens, or other backend details, even if the action returns them", async () => {
    const user = userEvent.setup();
    mockedStartAction.mockResolvedValue({
      error: "Etwas ist schiefgelaufen.",
      applicantId: "11111111-1111-1111-1111-111111111111",
      resumeToken: "super-secret-resume-token",
    } as never);
    render(<StartForm />);

    await user.type(screen.getByLabelText("E-Mail-Adresse"), "applicant@example.invalid");
    await user.type(screen.getByLabelText("Telefonnummer"), "+49 151 23456789");
    await user.click(screen.getByRole("button", { name: "Weiter" }));

    await screen.findByRole("alert");
    expect(screen.queryByText(/11111111-1111-1111-1111-111111111111/)).not.toBeInTheDocument();
    expect(screen.queryByText(/super-secret-resume-token/)).not.toBeInTheDocument();
  });

  test("label/input/aria-describedby/aria-invalid wiring on a validation error", async () => {
    const user = userEvent.setup();
    render(<StartForm />);

    await user.click(screen.getByRole("button", { name: "Weiter" }));

    const emailInput = await screen.findByLabelText("E-Mail-Adresse");
    await waitFor(() => expect(emailInput).toHaveAttribute("aria-invalid", "true"));

    const describedBy = emailInput.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    const errorNode = document.getElementById(describedBy!);
    expect(errorNode).toHaveTextContent("E-Mail-Adresse ist erforderlich.");
  });

  test("submits via the keyboard (Enter) without clicking the button", async () => {
    const user = userEvent.setup();
    mockedStartAction.mockResolvedValue({ error: "" } as never);
    render(<StartForm />);

    await user.type(screen.getByLabelText("E-Mail-Adresse"), "applicant@example.invalid");
    await user.type(screen.getByLabelText("Telefonnummer"), "+49 151 23456789{Enter}");

    await waitFor(() => expect(mockedStartAction).toHaveBeenCalledTimes(1));
  });
});
