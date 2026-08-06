// @vitest-environment jsdom
import { describe, expect, test, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StartModeSwitcher } from "@/components/start-mode-switcher";

// Infrastructure smoke test (Ticket 5.12.1) — proves jsdom, React
// Testing Library, user-event, jest-dom matchers, and the `@/*` alias
// all work together against a real, unmodified production component.
//
// app/start/actions.ts is mocked, not stubbed away by removing/loosening
// any guard: StartForm and RecoveryForm both call real Server Actions
// that transitively import "server-only" modules (lib/applicants/
// session-service.ts, recovery-service.ts) and Next-only request APIs
// (next/headers, next/navigation) that only work inside a real Next.js
// request — none of that exists under Vitest/jsdom. Mocking the action
// module is the correct boundary for a component test (verified live:
// without this mock, importing the real module throws
// "This module cannot be imported from a Client Component module",
// which is server-only's guard correctly doing its job outside Next's
// RSC-aware bundler — not a bug to work around by touching production
// code).
//
// Ticket 5.12.4 expands the original two-test smoke suite with full
// mode-switching, focus-management, and DOM-hygiene coverage.
vi.mock("@/app/start/actions", () => ({
  startOnboardingAction: vi.fn(),
  requestApplicantRecoveryAction: vi.fn(),
}));

const SWITCH_TO_RECOVERY_LABEL = "Sie haben bereits begonnen? Vorgang fortsetzen";
const SWITCH_TO_NEW_LABEL = "Noch nicht begonnen? Onboarding starten";

describe("StartModeSwitcher", () => {
  test("defaults to new-applicant mode with both StartForm fields", () => {
    render(<StartModeSwitcher />);

    expect(
      screen.getByRole("heading", { level: 1, name: "Onboarding starten" }),
    ).toBeInTheDocument();
    expect(screen.getByLabelText("E-Mail-Adresse")).toBeInTheDocument();
    expect(screen.getByLabelText("Telefonnummer")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: SWITCH_TO_RECOVERY_LABEL })).toBeInTheDocument();
  });

  test("only StartForm exists in the DOM initially — no recovery-only elements present", () => {
    render(<StartModeSwitcher />);

    expect(screen.getByRole("button", { name: "Weiter" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Link anfordern" })).not.toBeInTheDocument();
    expect(
      screen.queryByRole("heading", { level: 1, name: "Vorgang fortsetzen" }),
    ).not.toBeInTheDocument();
  });

  test("switches to continue mode and shows only the recovery form", async () => {
    const user = userEvent.setup();
    render(<StartModeSwitcher />);

    await user.click(screen.getByRole("button", { name: SWITCH_TO_RECOVERY_LABEL }));

    expect(
      screen.getByRole("heading", { level: 1, name: "Vorgang fortsetzen" }),
    ).toBeInTheDocument();
    expect(screen.getByLabelText("E-Mail-Adresse")).toBeInTheDocument();
    expect(screen.queryByLabelText("Telefonnummer")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: SWITCH_TO_NEW_LABEL })).toBeInTheDocument();
  });

  test("switching to recovery mode does not navigate or reload the page", async () => {
    const user = userEvent.setup();
    const beforeUrl = window.location.href;
    render(<StartModeSwitcher />);

    await user.click(screen.getByRole("button", { name: SWITCH_TO_RECOVERY_LABEL }));

    expect(window.location.href).toBe(beforeUrl);
  });

  test("StartForm fully unmounts when switching to recovery mode — no hidden leftovers", async () => {
    const user = userEvent.setup();
    render(<StartModeSwitcher />);

    await user.click(screen.getByRole("button", { name: SWITCH_TO_RECOVERY_LABEL }));

    expect(screen.queryByRole("button", { name: "Weiter" })).not.toBeInTheDocument();
    expect(screen.queryByPlaceholderText("+49 123 456789")).not.toBeInTheDocument();
    // Not just visually hidden — actually absent from the DOM.
    expect(document.querySelectorAll("form")).toHaveLength(1);
  });

  test("switching back to new-applicant mode fully unmounts RecoveryForm", async () => {
    const user = userEvent.setup();
    render(<StartModeSwitcher />);

    await user.click(screen.getByRole("button", { name: SWITCH_TO_RECOVERY_LABEL }));
    await user.click(screen.getByRole("button", { name: SWITCH_TO_NEW_LABEL }));

    expect(
      screen.getByRole("heading", { level: 1, name: "Onboarding starten" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Link anfordern" })).not.toBeInTheDocument();
    expect(screen.getByLabelText("Telefonnummer")).toBeInTheDocument();
    expect(document.querySelectorAll("form")).toHaveLength(1);
  });

  test("recovery confirmation state resets after switching back and reopening recovery mode", async () => {
    const { requestApplicantRecoveryAction } = await import("@/app/start/actions");
    vi.mocked(requestApplicantRecoveryAction).mockResolvedValue({
      success: true,
      message: "Falls zu dieser E-Mail-Adresse ein Vorgang existiert, haben wir Ihnen einen Link gesendet.",
    });

    const user = userEvent.setup();
    render(<StartModeSwitcher />);

    await user.click(screen.getByRole("button", { name: SWITCH_TO_RECOVERY_LABEL }));
    await user.type(screen.getByLabelText("E-Mail-Adresse"), "applicant@example.invalid");
    await user.click(screen.getByRole("button", { name: "Link anfordern" }));
    await screen.findByRole("status");

    // Switch away (unmounts RecoveryForm, discarding its local
    // confirmationMessage state) and back — a fresh RecoveryForm
    // instance must show the input again, not the stale confirmation.
    await user.click(screen.getByRole("button", { name: SWITCH_TO_NEW_LABEL }));
    await user.click(screen.getByRole("button", { name: SWITCH_TO_RECOVERY_LABEL }));

    expect(screen.getByLabelText("E-Mail-Adresse")).toBeInTheDocument();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  test("renders the correct heading and supporting text for each mode", async () => {
    const user = userEvent.setup();
    render(<StartModeSwitcher />);

    expect(
      screen.getByText("Geben Sie Ihre Kontaktdaten ein, um mit dem Onboarding zu beginnen."),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: SWITCH_TO_RECOVERY_LABEL }));

    expect(
      screen.getByText(
        "Sie haben bereits mit dem Onboarding begonnen? Geben Sie Ihre E-Mail-Adresse ein. Wir senden Ihnen einen Link zum Fortsetzen.",
      ),
    ).toBeInTheDocument();
  });

  test("the mode-switch control is a native button with type=button in both modes", async () => {
    const user = userEvent.setup();
    render(<StartModeSwitcher />);

    expect(screen.getByRole("button", { name: SWITCH_TO_RECOVERY_LABEL })).toHaveAttribute(
      "type",
      "button",
    );

    await user.click(screen.getByRole("button", { name: SWITCH_TO_RECOVERY_LABEL }));

    expect(screen.getByRole("button", { name: SWITCH_TO_NEW_LABEL })).toHaveAttribute(
      "type",
      "button",
    );
  });

  test("focus moves to the new mode's heading after switching, but not on initial mount", async () => {
    const user = userEvent.setup();
    render(<StartModeSwitcher />);

    // Initial mount: the heading must not have stolen focus.
    expect(document.activeElement).not.toBe(
      screen.getByRole("heading", { level: 1, name: "Onboarding starten" }),
    );

    await user.click(screen.getByRole("button", { name: SWITCH_TO_RECOVERY_LABEL }));

    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("heading", { level: 1, name: "Vorgang fortsetzen" }),
      ),
    );

    await user.click(screen.getByRole("button", { name: SWITCH_TO_NEW_LABEL }));

    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("heading", { level: 1, name: "Onboarding starten" }),
      ),
    );
  });

  test("keyboard tab order in new-applicant mode is logical: email, phone, submit, switch", async () => {
    const user = userEvent.setup();
    render(<StartModeSwitcher />);

    await user.tab();
    expect(document.activeElement).toBe(screen.getByLabelText("E-Mail-Adresse"));

    await user.tab();
    expect(document.activeElement).toBe(screen.getByLabelText("Telefonnummer"));

    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Weiter" }));

    await user.tab();
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: SWITCH_TO_RECOVERY_LABEL }),
    );
  });

  test("keyboard tab order in recovery mode is logical: email, submit, switch", async () => {
    const user = userEvent.setup();
    render(<StartModeSwitcher />);
    await user.click(screen.getByRole("button", { name: SWITCH_TO_RECOVERY_LABEL }));

    // Focus is on the newly shown heading (tabIndex=-1, so Tab from here
    // moves to the first genuinely tabbable element — the email input).
    await user.tab();
    expect(document.activeElement).toBe(screen.getByLabelText("E-Mail-Adresse"));

    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Link anfordern" }));

    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: SWITCH_TO_NEW_LABEL }));
  });

  test("no duplicate email inputs or hidden forms exist in either mode", async () => {
    const user = userEvent.setup();
    render(<StartModeSwitcher />);

    expect(screen.getAllByLabelText("E-Mail-Adresse")).toHaveLength(1);
    expect(document.querySelectorAll("form")).toHaveLength(1);

    await user.click(screen.getByRole("button", { name: SWITCH_TO_RECOVERY_LABEL }));

    expect(screen.getAllByLabelText("E-Mail-Adresse")).toHaveLength(1);
    expect(document.querySelectorAll("form")).toHaveLength(1);
  });
});
