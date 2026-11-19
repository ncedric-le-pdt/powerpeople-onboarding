// @vitest-environment jsdom
import { beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const { targetsMock, sendMock } = vi.hoisted(() => ({ targetsMock: vi.fn(), sendMock: vi.fn() }));

vi.mock("@/app/office/(dashboard)/belehrungen/actions", () => ({
  getInvitationTargetsAction: targetsMock,
  sendInvitationsAction: sendMock,
  correctInvitationEmailAction: vi.fn(),
}));

import { BelehrungenInvitationDialog } from "@/components/office/belehrungen-invitation-dialog";

const A = "11111111-1111-1111-1111-111111111111";
const B = "22222222-2222-2222-2222-222222222222";
const C = "33333333-3333-3333-3333-333333333333";

function target(id: string, last: string, eligibility: string, email: string | null, isHistorical = false) {
  return {
    applicantId: id,
    firstName: "Erika",
    lastName: last,
    personalnummer: "1",
    recipientEmail: email,
    emailOverridden: false,
    eligibility,
    isHistorical,
  };
}

beforeAll(() => {
  // jsdom has no <dialog> modal support.
  HTMLDialogElement.prototype.showModal ||= function showModal(this: HTMLDialogElement) {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close ||= function close(this: HTMLDialogElement) {
    this.removeAttribute("open");
  };
});

beforeEach(() => {
  targetsMock.mockReset();
  sendMock.mockReset();
  targetsMock.mockResolvedValue({
    success: true,
    mode: "live",
    notFoundCount: 0,
    max: 50,
    targets: [
      target(A, "Alpha", "ok", "a@example.invalid"),
      target(B, "Beta", "missing_email", null),
      target(C, "Gamma", "invalid_email", "kaputt"),
    ],
  });
});

describe("BelehrungenInvitationDialog (bulk review)", () => {
  test("shows selected count, eligible recipients and the missing / invalid addresses", async () => {
    render(<BelehrungenInvitationDialog kind="initial" applicantIds={[A, B, C]} mode="live" onClose={vi.fn()} />);

    await waitFor(() => expect(screen.getByTestId("eligible-count")).toHaveTextContent("1"));
    expect(screen.getByTestId("invitation-review")).toHaveTextContent("3 Mitarbeiter ausgewählt");
    expect(screen.getByTestId("skipped-count")).toHaveTextContent("2");
    expect(screen.getByText("a@example.invalid")).toBeInTheDocument();
    const skipped = screen.getByRole("list", { name: "Übersprungen", hidden: true });
    expect(within(skipped).getByText("Keine E-Mail-Adresse")).toBeInTheDocument();
    expect(within(skipped).getByText("Ungültige E-Mail-Adresse")).toBeInTheDocument();
  });

  test("submits only the eligible employees, once, and shows successful / skipped / failed", async () => {
    const user = userEvent.setup();
    let release!: (value: unknown) => void;
    sendMock.mockReturnValue(new Promise((resolve) => (release = resolve)));
    render(<BelehrungenInvitationDialog kind="initial" applicantIds={[A, B, C]} mode="live" onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId("eligible-count")).toHaveTextContent("1"));

    const confirm = screen.getByRole("button", { name: "1 Einladung senden" });
    await user.click(confirm);
    await user.click(confirm); // double click while pending
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(sendMock.mock.calls[0][0]).toMatchObject({ applicantIds: [A], kind: "initial" });
    expect(sendMock.mock.calls[0][0].requestKey).toMatch(/^[0-9a-f-]{36}$/);
    expect(screen.getByRole("button", { name: "Wird verarbeitet …" })).toBeDisabled();

    release({
      success: true,
      mode: "live",
      rows: [{ applicantId: A, outcome: "sent", message: "Einladung versendet" }],
      summary: { successful: 1, skipped: 0, failed: 0 },
    });
    await waitFor(() => expect(screen.getByTestId("invitation-result")).toHaveTextContent("1 erfolgreich · 0 übersprungen · 0 fehlgeschlagen"));
    // After the result the confirm button is gone: no way to submit again.
    expect(screen.queryByRole("button", { name: /Einladung senden/ })).not.toBeInTheDocument();
  });

  test("off mode cannot be confirmed and says no email is sent", async () => {
    render(<BelehrungenInvitationDialog kind="initial" applicantIds={[A]} mode="off" onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId("eligible-count")).toBeInTheDocument());
    expect(screen.getByTestId("send-mode-notice")).toHaveTextContent("keine E-Mails");
    expect(screen.getByRole("button", { name: /senden/ })).toBeDisabled();
  });

  test("preview mode labels the action as not sending and shows the e-mail preview afterwards", async () => {
    const user = userEvent.setup();
    sendMock.mockResolvedValue({
      success: true,
      mode: "preview",
      rows: [{ applicantId: A, outcome: "prepared_preview", message: "Testmodus" }],
      summary: { successful: 1, skipped: 0, failed: 0 },
      preview: { subject: "Betreff", text: "Hallo", recipientEmail: "a@example.invalid" },
    });
    render(<BelehrungenInvitationDialog kind="initial" applicantIds={[A]} mode="preview" onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId("eligible-count")).toBeInTheDocument());
    await user.click(screen.getByRole("button", { name: /kein Versand/ }));
    await waitFor(() => expect(screen.getByText(/nicht versendet/)).toBeInTheDocument());
  });

  test("resend / reminder skip the target review and ask for one confirmation", async () => {
    const user = userEvent.setup();
    sendMock.mockResolvedValue({
      success: true,
      mode: "live",
      rows: [{ applicantId: A, outcome: "cooldown", message: "Wartezeit aktiv: Eine weitere E-Mail ist in 7 Minuten möglich." }],
      summary: { successful: 0, skipped: 1, failed: 0 },
    });
    render(
      <BelehrungenInvitationDialog kind="resend" applicantIds={[A]} mode="live" recipientEmail="a@example.invalid" onClose={vi.fn()} />,
    );
    expect(targetsMock).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Einladung erneut senden" }));
    expect(sendMock.mock.calls[0][0]).toMatchObject({ applicantIds: [A], kind: "resend" });
    await waitFor(() => expect(screen.getByTestId("invitation-result")).toHaveTextContent("Wartezeit aktiv"));
  });
});

describe("BelehrungenInvitationDialog (historical paper employees)", () => {
  const H = "44444444-4444-4444-4444-444444444444";

  test("a single historical employee needs the explicit confirmation before anything can be sent", async () => {
    const user = userEvent.setup();
    targetsMock.mockResolvedValue({
      success: true,
      mode: "live",
      notFoundCount: 0,
      max: 50,
      targets: [target(H, "Historisch", "ok", "h@example.invalid", true)],
    });
    sendMock.mockResolvedValue({
      success: true,
      mode: "live",
      rows: [{ applicantId: H, outcome: "sent", message: "Einladung versendet" }],
      summary: { successful: 1, skipped: 0, failed: 0 },
    });
    render(<BelehrungenInvitationDialog kind="initial" applicantIds={[H]} mode="live" onClose={vi.fn()} />);

    await waitFor(() => expect(screen.getByTestId("historical-confirmation")).toBeInTheDocument());
    expect(screen.getByTestId("historical-confirmation")).toHaveTextContent("Papier");
    const send = screen.getByRole("button", { name: "1 Einladung senden" });
    expect(send).toBeDisabled();

    await user.click(within(screen.getByTestId("historical-confirmation")).getByRole("checkbox"));
    expect(send).toBeEnabled();
    await user.click(send);

    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(sendMock).toHaveBeenCalledWith(expect.objectContaining({ applicantIds: [H], kind: "initial", historicalConfirmed: true }));
  });

  test("a historical employee inside a bulk is skipped with a reason and never confirmed", async () => {
    const user = userEvent.setup();
    targetsMock.mockResolvedValue({
      success: true,
      mode: "live",
      notFoundCount: 0,
      max: 50,
      targets: [target(A, "Alpha", "ok", "a@example.invalid"), target(H, "Historisch", "ok", "h@example.invalid", true)],
    });
    sendMock.mockResolvedValue({
      success: true,
      mode: "live",
      rows: [{ applicantId: A, outcome: "sent", message: "Einladung versendet" }],
      summary: { successful: 1, skipped: 0, failed: 0 },
    });
    render(<BelehrungenInvitationDialog kind="initial" applicantIds={[A, H]} mode="live" onClose={vi.fn()} />);

    await waitFor(() => expect(screen.getByTestId("eligible-count")).toHaveTextContent("1"));
    expect(screen.queryByTestId("historical-confirmation")).not.toBeInTheDocument();
    const skipped = screen.getByRole("list", { name: "Übersprungen", hidden: true });
    expect(within(skipped).getByText(/Historisch \(Papier\)/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "1 Einladung senden" }));
    const call = sendMock.mock.calls[0][0];
    expect(call.applicantIds).toEqual([A]);
    expect(call).not.toHaveProperty("historicalConfirmed");
  });
});

describe("BelehrungenInvitationDialog (historical employee in preview mode)", () => {
  const H = "44444444-4444-4444-4444-444444444444";

  test("names the historical employee, explains the confirmation needed for a real send, and does not require it", async () => {
    const user = userEvent.setup();
    targetsMock.mockResolvedValue({
      success: true,
      mode: "preview",
      notFoundCount: 0,
      max: 50,
      targets: [target(H, "Historisch", "ok", "h@example.invalid", true)],
    });
    sendMock.mockResolvedValue({
      success: true,
      mode: "preview",
      rows: [{ applicantId: H, outcome: "prepared_preview", message: "Testmodus: vorbereitet, nichts versendet" }],
      summary: { successful: 1, skipped: 0, failed: 0 },
    });
    render(<BelehrungenInvitationDialog kind="initial" applicantIds={[H]} mode="preview" onClose={vi.fn()} />);

    await waitFor(() => expect(screen.getByTestId("historical-preview-notice")).toBeInTheDocument());
    const notice = screen.getByTestId("historical-preview-notice");
    expect(notice).toHaveTextContent("Historisch (Papier)");
    expect(notice).toHaveTextContent("Papier unterschrieben");
    expect(notice).toHaveTextContent("Bestätigung");
    expect(screen.queryByTestId("historical-confirmation")).not.toBeInTheDocument();

    const preview = screen.getByRole("button", { name: /Vorschau erzeugen/ });
    expect(preview).toBeEnabled();
    await user.click(preview);
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(sendMock.mock.calls[0][0]).not.toHaveProperty("historicalConfirmed");
  });

  test("a historical employee inside a preview bulk is still listed as skipped with the historical reason", async () => {
    targetsMock.mockResolvedValue({
      success: true,
      mode: "preview",
      notFoundCount: 0,
      max: 50,
      targets: [target(A, "Alpha", "ok", "a@example.invalid"), target(H, "Historisch", "ok", "h@example.invalid", true)],
    });
    render(<BelehrungenInvitationDialog kind="initial" applicantIds={[A, H]} mode="preview" onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId("eligible-count")).toHaveTextContent("1"));
    const skipped = screen.getByRole("list", { name: "Übersprungen", hidden: true });
    expect(within(skipped).getByText(/Historisch \(Papier\)/)).toBeInTheDocument();
  });
});
