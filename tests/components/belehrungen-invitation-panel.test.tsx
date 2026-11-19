// @vitest-environment jsdom
import { beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const { correctMock, refreshMock, resolveMock } = vi.hoisted(() => ({ correctMock: vi.fn(), refreshMock: vi.fn(), resolveMock: vi.fn() }));

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: refreshMock }) }));
vi.mock("@/app/office/(dashboard)/belehrungen/actions", () => ({
  getInvitationTargetsAction: vi.fn(),
  sendInvitationsAction: vi.fn(),
  correctInvitationEmailAction: correctMock,
  resolveUnknownSendAction: resolveMock,
}));

import { BelehrungenInvitationPanel } from "@/components/office/belehrungen-invitation-panel";
import type { InvitationState } from "@/lib/belehrungen/invitation-types";

const ID = "11111111-1111-1111-1111-111111111111";

const BASE: InvitationState = {
  cycleStatus: null,
  invitationStatus: null,
  invitedAt: null,
  originalEmail: "erika@example.invalid",
  invitationEmail: "erika@example.invalid",
  emailOverridden: false,
  emailChangedAt: null,
  emailChangedByName: null,
  sendInFlight: false,
  unknownSends: [],
  events: [],
};

beforeAll(() => {
  HTMLDialogElement.prototype.showModal ||= function showModal(this: HTMLDialogElement) {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close ||= function close(this: HTMLDialogElement) {
    this.removeAttribute("open");
  };
});

beforeEach(() => {
  correctMock.mockReset();
  refreshMock.mockReset();
  resolveMock.mockReset();
});

describe("BelehrungenInvitationPanel", () => {
  test("not yet invited: only the initial send is offered; WhatsApp is a non-interactive placeholder", () => {
    render(<BelehrungenInvitationPanel applicantId={ID} mode="live" state={BASE} />);
    expect(screen.getByTestId("invitation-status")).toHaveTextContent("Exportiert – noch nicht eingeladen");
    expect(screen.getByRole("button", { name: "Belehrung senden" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Erneut senden" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Erinnerung senden" })).not.toBeInTheDocument();
    const whatsapp = screen.getByTestId("whatsapp-placeholder");
    expect(whatsapp).toHaveTextContent("WhatsApp — Demnächst verfügbar");
    expect(whatsapp.tagName).not.toBe("BUTTON");
    expect(within(whatsapp).queryByRole("link")).toBeNull();
  });

  test("sent: Geschickt with resend and reminder; started cycles offer no sending at all", () => {
    const { rerender } = render(
      <BelehrungenInvitationPanel applicantId={ID} mode="live" state={{ ...BASE, cycleStatus: "invited", invitationStatus: "sent", invitedAt: "2026-10-01T10:00:00Z" }} />,
    );
    expect(screen.getByTestId("invitation-status")).toHaveTextContent("Geschickt");
    expect(screen.getByRole("button", { name: "Erneut senden" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Erinnerung senden" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Belehrung senden" })).not.toBeInTheDocument();

    rerender(<BelehrungenInvitationPanel applicantId={ID} mode="live" state={{ ...BASE, cycleStatus: "in_progress", invitationStatus: "sent" }} />);
    expect(screen.queryByRole("button", { name: /senden/ })).not.toBeInTheDocument();
  });

  test("an unconfirmed delivery is never shown as Geschickt and only allows an explicit resend", () => {
    render(<BelehrungenInvitationPanel applicantId={ID} mode="live" state={{ ...BASE, cycleStatus: "pending", invitationStatus: "pending" }} />);
    expect(screen.getByTestId("invitation-status")).toHaveTextContent("Zustellung nicht bestätigt");
    expect(screen.getByTestId("invitation-status")).not.toHaveTextContent(/^Geschickt$/);
    expect(screen.getByRole("button", { name: "Erneut senden" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Erinnerung senden" })).not.toBeInTheDocument();
  });

  test("off mode disables sending and says so; an in-flight send disables it too", () => {
    const { rerender } = render(<BelehrungenInvitationPanel applicantId={ID} mode="off" state={BASE} />);
    expect(screen.getByRole("button", { name: "Belehrung senden" })).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent("deaktiviert");
    rerender(<BelehrungenInvitationPanel applicantId={ID} mode="live" state={{ ...BASE, sendInFlight: true }} />);
    expect(screen.getByRole("button", { name: "Belehrung senden" })).toBeDisabled();
  });

  test("the invitation email is shown apart from the original once corrected, with who and when", () => {
    render(
      <BelehrungenInvitationPanel
        applicantId={ID}
        mode="live"
        state={{
          ...BASE,
          invitationEmail: "neu@example.invalid",
          emailOverridden: true,
          emailChangedAt: "2026-10-02T09:00:00Z",
          emailChangedByName: "Max Office",
        }}
      />,
    );
    expect(screen.getByTestId("invitation-email")).toHaveTextContent("neu@example.invalid");
    expect(screen.getByTestId("original-email")).toHaveTextContent("erika@example.invalid");
    expect(screen.getByTestId("original-email")).toHaveTextContent("korrigiert von Max Office");
  });

  test("history lists events with timestamps and responsible user; test-mode events are marked", () => {
    render(
      <BelehrungenInvitationPanel
        applicantId={ID}
        mode="preview"
        state={{
          ...BASE,
          events: [
            { eventType: "delivery_failed", mode: "live", createdAt: "2026-10-03T10:00:00Z", actorName: "Max Office", errorCode: "validation_error" },
            { eventType: "invitation_prepared", mode: "preview", createdAt: "2026-10-02T10:00:00Z", actorName: "Max Office", errorCode: null },
            { eventType: "email_corrected", mode: "live", createdAt: "2026-10-01T10:00:00Z", actorName: null, errorCode: null },
          ],
        }}
      />,
    );
    const items = within(screen.getByTestId("invitation-history")).getAllByRole("listitem");
    expect(items).toHaveLength(3);
    expect(items[0]).toHaveTextContent("Zustellung fehlgeschlagen");
    expect(items[0]).toHaveTextContent("Max Office");
    expect(items[1]).toHaveTextContent("Einladung vorbereitet");
    expect(items[1]).toHaveTextContent("(Testmodus)");
    expect(items[2]).toHaveTextContent("E-Mail-Adresse korrigiert");
  });

  test("correcting the email submits once and shows the revocation message", async () => {
    const user = userEvent.setup();
    let release!: (value: unknown) => void;
    correctMock.mockReturnValue(new Promise((resolve) => (release = resolve)));
    render(<BelehrungenInvitationPanel applicantId={ID} mode="live" state={{ ...BASE, cycleStatus: "invited", invitationStatus: "sent" }} />);

    await user.click(screen.getByRole("button", { name: "E-Mail korrigieren" }));
    expect(screen.getByText(/Ein bestehender Einladungslink wird dabei widerrufen/)).toBeInTheDocument();
    const input = screen.getByLabelText("Einladungs-E-Mail-Adresse");
    await user.clear(input);
    await user.type(input, "neu@example.invalid");
    const save = screen.getByRole("button", { name: "Speichern" });
    await user.click(save);
    expect(screen.getByRole("button", { name: "Wird gespeichert …" })).toBeDisabled();
    expect(correctMock).toHaveBeenCalledTimes(1);
    expect(correctMock).toHaveBeenCalledWith(ID, "neu@example.invalid");

    release({ success: true, message: "Die Einladungs-E-Mail wurde korrigiert. Der bisherige Einladungslink wurde widerrufen – bitte senden Sie die Einladung neu." });
    await waitFor(() => expect(screen.getByText(/widerrufen – bitte senden/)).toBeInTheDocument());
    expect(refreshMock).toHaveBeenCalled();
  });

  test("unknown sends: Office can confirm delivered / not delivered explicitly; nothing without a click", async () => {
    resolveMock.mockResolvedValue({ success: true, message: "Als zugestellt bestätigt." });
    const SEND = "22222222-2222-2222-2222-222222222222";
    const state = { ...BASE, invitationStatus: "pending" as const, unknownSends: [{ sendId: SEND, kind: "initial" as const, at: "2026-11-18T10:00:00Z" }] };
    render(<BelehrungenInvitationPanel applicantId={ID} mode="live" state={state} />);
    const box = screen.getByTestId("unknown-sends");
    expect(resolveMock).not.toHaveBeenCalled();
    await userEvent.click(within(box).getByRole("button", { name: "Als zugestellt bestätigen" }));
    await waitFor(() => expect(resolveMock).toHaveBeenCalledWith({ applicantId: ID, sendId: SEND, resolution: "delivered" }));
    expect(await screen.findByText("Als zugestellt bestätigt.")).toBeInTheDocument();
    await userEvent.click(within(box).getByRole("button", { name: "Als nicht zugestellt bestätigen" }));
    await waitFor(() => expect(resolveMock).toHaveBeenLastCalledWith({ applicantId: ID, sendId: SEND, resolution: "not_delivered" }));
  });

  test("no unknown sends: no recovery box", () => {
    render(<BelehrungenInvitationPanel applicantId={ID} mode="live" state={BASE} />);
    expect(screen.queryByTestId("unknown-sends")).toBeNull();
  });
});
