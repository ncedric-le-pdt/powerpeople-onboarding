// @vitest-environment jsdom
import { describe, expect, test, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { BelehrungSection } from "@/components/onboarding/belehrung-section";
import { generateOrGetBelehrungAction } from "@/app/onboarding/[resumeTokenId]/review/actions";
import type { BelehrungDisplayState } from "@/lib/applicants/belehrung-service";

vi.mock("@/app/onboarding/[resumeTokenId]/review/actions", () => ({
  generateOrGetBelehrungAction: vi.fn(),
}));

const mockedAction = vi.mocked(generateOrGetBelehrungAction);

const RESUME_TOKEN_ID = "33333333-3333-3333-3333-333333333333";

function notGenerated(type: "sicherheitsbelehrung" | "folgebelehrung"): BelehrungDisplayState {
  return { belehrungType: type, status: "not_generated", generatedAt: null };
}

function generated(type: "sicherheitsbelehrung" | "folgebelehrung"): BelehrungDisplayState {
  return {
    belehrungType: type,
    status: "generated",
    generatedAt: "2026-09-07T12:00:00Z",
  };
}

// generateOrGetBelehrungAction's own result shape, distinct from
// BelehrungDisplayState — it always carries a signedUrl on success (see
// BelehrungGenerateResult), unlike the initial page-load status.
function generateResult(type: "sicherheitsbelehrung" | "folgebelehrung") {
  return {
    success: true as const,
    state: generated(type),
    signedUrl: "https://example.invalid/signed.pdf",
  };
}

beforeEach(() => {
  mockedAction.mockReset();
  vi.spyOn(window, "open").mockReturnValue({ close: vi.fn(), location: { assign: vi.fn() } } as never);
});

describe("BelehrungSection", () => {
  test("shows both Sicherheitsbelehrung and Folgebelehrung", () => {
    render(
      <BelehrungSection
        resumeTokenId={RESUME_TOKEN_ID}
        initialStates={[notGenerated("sicherheitsbelehrung"), notGenerated("folgebelehrung")]}
      />,
    );
    expect(screen.getByText("Sicherheitsbelehrung")).toBeInTheDocument();
    expect(screen.getByText("Folgebelehrung")).toBeInTheDocument();
  });

  test("not-generated state shows 'Erstellen'", () => {
    render(
      <BelehrungSection
        resumeTokenId={RESUME_TOKEN_ID}
        initialStates={[notGenerated("sicherheitsbelehrung"), notGenerated("folgebelehrung")]}
      />,
    );
    const buttons = screen.getAllByRole("button", { name: "Erstellen" });
    expect(buttons).toHaveLength(2);
  });

  test("generated state shows 'PDF öffnen / herunterladen'", () => {
    render(
      <BelehrungSection
        resumeTokenId={RESUME_TOKEN_ID}
        initialStates={[generated("sicherheitsbelehrung"), notGenerated("folgebelehrung")]}
      />,
    );
    expect(screen.getByRole("button", { name: "PDF öffnen / herunterladen" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Erstellen" })).toBeInTheDocument();
  });

  test("clicking 'Erstellen' shows a loading state, then the generated state on success", async () => {
    const user = userEvent.setup();
    let resolveAction: (value: Awaited<ReturnType<typeof generateOrGetBelehrungAction>>) => void;
    mockedAction.mockReturnValue(
      new Promise((resolve) => {
        resolveAction = resolve;
      }),
    );

    render(
      <BelehrungSection
        resumeTokenId={RESUME_TOKEN_ID}
        initialStates={[notGenerated("sicherheitsbelehrung"), notGenerated("folgebelehrung")]}
      />,
    );

    await user.click(screen.getAllByRole("button", { name: "Erstellen" })[0]);
    expect(screen.getByRole("button", { name: "Wird erstellt …" })).toBeDisabled();

    resolveAction!(generateResult("sicherheitsbelehrung"));

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "PDF öffnen / herunterladen" })).toBeInTheDocument();
    });
  });

  test("generic error is shown on failure, without any internal detail", async () => {
    const user = userEvent.setup();
    mockedAction.mockResolvedValue({
      success: false,
      error: "Bei der Verarbeitung Ihrer Anfrage ist ein Fehler aufgetreten. Bitte versuchen Sie es später erneut.",
    });

    render(
      <BelehrungSection
        resumeTokenId={RESUME_TOKEN_ID}
        initialStates={[notGenerated("sicherheitsbelehrung"), notGenerated("folgebelehrung")]}
      />,
    );

    await user.click(screen.getAllByRole("button", { name: "Erstellen" })[0]);

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Bei der Verarbeitung Ihrer Anfrage ist ein Fehler aufgetreten. Bitte versuchen Sie es später erneut.",
      );
    });
    // Still shows "Erstellen" — a failure never silently claims success.
    expect(screen.getAllByRole("button", { name: "Erstellen" })).toHaveLength(2);
  });

  test("calls the action with the resumeTokenId and the specific belehrung type clicked, nothing else", async () => {
    const user = userEvent.setup();
    mockedAction.mockResolvedValue(generateResult("folgebelehrung"));

    render(
      <BelehrungSection
        resumeTokenId={RESUME_TOKEN_ID}
        initialStates={[notGenerated("sicherheitsbelehrung"), notGenerated("folgebelehrung")]}
      />,
    );

    const buttons = screen.getAllByRole("button", { name: "Erstellen" });
    await user.click(buttons[1]); // folgebelehrung is second

    expect(mockedAction).toHaveBeenCalledWith(RESUME_TOKEN_ID, "folgebelehrung");
    expect(mockedAction).toHaveBeenCalledTimes(1);
  });

  test("renders no acknowledgement checkbox, signature field, or upload control", () => {
    render(
      <BelehrungSection
        resumeTokenId={RESUME_TOKEN_ID}
        initialStates={[generated("sicherheitsbelehrung"), generated("folgebelehrung")]}
      />,
    );
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/unterschrift|signatur/i)).not.toBeInTheDocument();
  });
});
