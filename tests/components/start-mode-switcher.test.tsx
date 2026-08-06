// @vitest-environment jsdom
import { describe, expect, test, vi } from "vitest";
import { render, screen } from "@testing-library/react";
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
// code). Full submission-flow coverage with meaningful mock assertions
// belongs to Ticket 5.12.4; Ticket 5.12.5's Playwright suite covers the
// real, unmocked end-to-end path.
vi.mock("@/app/start/actions", () => ({
  startOnboardingAction: vi.fn(),
  requestApplicantRecoveryAction: vi.fn(),
}));
describe("StartModeSwitcher", () => {
  test("defaults to new-applicant mode with both StartForm fields", () => {
    render(<StartModeSwitcher />);

    expect(
      screen.getByRole("heading", { level: 1, name: "Onboarding starten" }),
    ).toBeInTheDocument();
    expect(screen.getByLabelText("E-Mail-Adresse")).toBeInTheDocument();
    expect(screen.getByLabelText("Telefonnummer")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Sie haben bereits begonnen? Vorgang fortsetzen" }),
    ).toBeInTheDocument();
  });

  test("switches to continue mode and shows only the recovery form", async () => {
    const user = userEvent.setup();
    render(<StartModeSwitcher />);

    await user.click(
      screen.getByRole("button", { name: "Sie haben bereits begonnen? Vorgang fortsetzen" }),
    );

    expect(
      screen.getByRole("heading", { level: 1, name: "Vorgang fortsetzen" }),
    ).toBeInTheDocument();
    expect(screen.getByLabelText("E-Mail-Adresse")).toBeInTheDocument();
    expect(screen.queryByLabelText("Telefonnummer")).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Noch nicht begonnen? Onboarding starten" }),
    ).toBeInTheDocument();
  });
});
