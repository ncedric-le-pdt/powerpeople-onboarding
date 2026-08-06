// @vitest-environment jsdom
import { describe, expect, test, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { RecoveryForm } from "@/components/recovery-form";
import { requestApplicantRecoveryAction } from "@/app/start/actions";

vi.mock("@/app/start/actions", () => ({
  startOnboardingAction: vi.fn(),
  requestApplicantRecoveryAction: vi.fn(),
}));

const mockedRecoveryAction = vi.mocked(requestApplicantRecoveryAction);

const NEUTRAL_MESSAGE =
  "Falls zu dieser E-Mail-Adresse ein Vorgang existiert, haben wir Ihnen einen Link zum Fortsetzen gesendet. Bitte prüfen Sie Ihr Postfach.";

describe("RecoveryForm", () => {
  test("renders only an email input, no phone field", () => {
    render(<RecoveryForm />);

    expect(screen.getByLabelText("E-Mail-Adresse")).toBeInTheDocument();
    expect(screen.queryByLabelText("Telefonnummer")).not.toBeInTheDocument();
  });

  test("empty email shows the required error and does not call the action", async () => {
    const user = userEvent.setup();
    render(<RecoveryForm />);

    await user.click(screen.getByRole("button", { name: "Link anfordern" }));

    expect(await screen.findByText("E-Mail-Adresse ist erforderlich.")).toBeInTheDocument();
    expect(mockedRecoveryAction).not.toHaveBeenCalled();
  });

  test("malformed email shows the format error and does not call the action", async () => {
    const user = userEvent.setup();
    render(<RecoveryForm />);

    await user.type(screen.getByLabelText("E-Mail-Adresse"), "not-an-email");
    await user.click(screen.getByRole("button", { name: "Link anfordern" }));

    expect(
      await screen.findByText("Bitte geben Sie eine gültige E-Mail-Adresse ein."),
    ).toBeInTheDocument();
    expect(mockedRecoveryAction).not.toHaveBeenCalled();
  });

  test("valid email calls the mocked recovery action exactly once with the typed email", async () => {
    const user = userEvent.setup();
    mockedRecoveryAction.mockResolvedValue({ success: true, message: NEUTRAL_MESSAGE });
    render(<RecoveryForm />);

    await user.type(screen.getByLabelText("E-Mail-Adresse"), "applicant@example.invalid");
    await user.click(screen.getByRole("button", { name: "Link anfordern" }));

    await waitFor(() => expect(mockedRecoveryAction).toHaveBeenCalledTimes(1));
    expect(mockedRecoveryAction).toHaveBeenCalledWith({ email: "applicant@example.invalid" });
  });

  test("a known-looking email and an unknown-looking email produce the exact same visible confirmation", async () => {
    mockedRecoveryAction.mockResolvedValue({ success: true, message: NEUTRAL_MESSAGE });

    const user1 = userEvent.setup();
    const { unmount } = render(<RecoveryForm />);
    await user1.type(screen.getByLabelText("E-Mail-Adresse"), "known-applicant@example.invalid");
    await user1.click(screen.getByRole("button", { name: "Link anfordern" }));
    const knownConfirmation = await screen.findByRole("status");
    const knownText = knownConfirmation.textContent;
    unmount();

    const user2 = userEvent.setup();
    render(<RecoveryForm />);
    await user2.type(screen.getByLabelText("E-Mail-Adresse"), "unknown-nobody@example.invalid");
    await user2.click(screen.getByRole("button", { name: "Link anfordern" }));
    const unknownConfirmation = await screen.findByRole("status");

    expect(unknownConfirmation.textContent).toBe(knownText);
  });

  test("neutral server-owned confirmation message renders with role=status and the exact returned text", async () => {
    const user = userEvent.setup();
    mockedRecoveryAction.mockResolvedValue({ success: true, message: NEUTRAL_MESSAGE });
    render(<RecoveryForm />);

    await user.type(screen.getByLabelText("E-Mail-Adresse"), "applicant@example.invalid");
    await user.click(screen.getByRole("button", { name: "Link anfordern" }));

    const status = await screen.findByRole("status");
    expect(status).toHaveTextContent(NEUTRAL_MESSAGE);
  });

  test("the email input disappears after a successful submission", async () => {
    const user = userEvent.setup();
    mockedRecoveryAction.mockResolvedValue({ success: true, message: NEUTRAL_MESSAGE });
    render(<RecoveryForm />);

    await user.type(screen.getByLabelText("E-Mail-Adresse"), "applicant@example.invalid");
    await user.click(screen.getByRole("button", { name: "Link anfordern" }));

    await screen.findByRole("status");
    expect(screen.queryByLabelText("E-Mail-Adresse")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Link anfordern" })).not.toBeInTheDocument();
  });

  test("server failure shows a generic visible error with role=alert", async () => {
    const user = userEvent.setup();
    mockedRecoveryAction.mockResolvedValue({
      success: false,
      error: "Bitte überprüfen Sie Ihre Angaben und versuchen Sie es erneut.",
    });
    render(<RecoveryForm />);

    await user.type(screen.getByLabelText("E-Mail-Adresse"), "applicant@example.invalid");
    await user.click(screen.getByRole("button", { name: "Link anfordern" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Bitte überprüfen Sie Ihre Angaben und versuchen Sie es erneut.");
    // The form stays interactive after a failure — only success removes it.
    expect(screen.getByLabelText("E-Mail-Adresse")).toBeInTheDocument();
  });

  test("no applicant existence, token, ID, or raw backend error leaks into the DOM", async () => {
    const user = userEvent.setup();
    mockedRecoveryAction.mockResolvedValue({
      success: false,
      error: "Bitte überprüfen Sie Ihre Angaben und versuchen Sie es erneut.",
    });
    render(<RecoveryForm />);

    await user.type(screen.getByLabelText("E-Mail-Adresse"), "applicant@example.invalid");
    await user.click(screen.getByRole("button", { name: "Link anfordern" }));

    await screen.findByRole("alert");
    expect(document.body.textContent).not.toMatch(/applicantExists|resumeToken|not found|does not exist/i);
  });

  test("submit button is disabled while the action is pending", async () => {
    const user = userEvent.setup();
    let resolveAction!: (value: { success: true; message: string }) => void;
    mockedRecoveryAction.mockImplementation(
      () => new Promise((resolve) => { resolveAction = resolve; }),
    );
    render(<RecoveryForm />);

    await user.type(screen.getByLabelText("E-Mail-Adresse"), "applicant@example.invalid");
    const submitButton = screen.getByRole("button", { name: "Link anfordern" });
    expect(submitButton).not.toBeDisabled();

    await user.click(submitButton);
    await waitFor(() => expect(submitButton).toBeDisabled());

    resolveAction({ success: true, message: NEUTRAL_MESSAGE });
    await screen.findByRole("status");
  });

  test("label/input/aria-describedby/aria-invalid wiring on a validation error", async () => {
    const user = userEvent.setup();
    render(<RecoveryForm />);

    await user.click(screen.getByRole("button", { name: "Link anfordern" }));

    const emailInput = await screen.findByLabelText("E-Mail-Adresse");
    await waitFor(() => expect(emailInput).toHaveAttribute("aria-invalid", "true"));

    const describedBy = emailInput.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy!)).toHaveTextContent(
      "E-Mail-Adresse ist erforderlich.",
    );
  });
});
