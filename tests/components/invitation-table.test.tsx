// @vitest-environment jsdom
import { describe, expect, test, vi, beforeEach } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { OfficeInvitationListItem } from "@/lib/office/invitations-service";

const { mockCorrectAction, mockSendAction, mockRefresh } = vi.hoisted(() => ({
  mockCorrectAction: vi.fn(),
  mockSendAction: vi.fn(),
  mockRefresh: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: mockRefresh, push: vi.fn() }),
}));
vi.mock("@/app/office/(dashboard)/invitations/actions", () => ({
  correctInboundEmailAction: mockCorrectAction,
  sendInvitationAction: mockSendAction,
}));

import { InvitationTable } from "@/components/office/invitation-table";

function item(overrides: Partial<OfficeInvitationListItem>): OfficeInvitationListItem {
  return {
    inboundCandidateId: "c-1",
    zvooveResourceId: "100007136",
    zvooveOfficeId: 100,
    inboundStatus: "imported",
    inboundErrorCode: null,
    inboundAttemptCount: 1,
    inboundLastAttemptedAt: "2026-09-29T10:00:00Z",
    discoveredAt: "2026-09-29T09:59:00Z",
    applicantId: "a-1",
    firstName: "Eva",
    lastName: "Muster",
    email: "eva@example.invalid",
    applicantStatus: "in_progress",
    applicantCurrentStep: 1,
    personalnummer: "100007136",
    invitationStatus: "sent",
    invitationErrorCode: null,
    invitationAttemptCount: 1,
    invitationLastAttemptedAt: "2026-09-29T10:01:00Z",
    invitationSentAt: "2026-09-29T10:01:00Z",
    latestAttemptStatus: "sent",
    latestAttemptErrorCode: null,
    latestAttemptAt: "2026-09-29T10:01:00Z",
    correctedEmail: null,
    correctedAt: null,
    correctedByName: null,
    category: "sent",
    ...overrides,
  };
}

const EMAIL_MISSING = item({
  inboundCandidateId: "c-missing",
  zvooveResourceId: "100007200",
  inboundStatus: "email_missing",
  inboundErrorCode: "email_missing",
  applicantId: null,
  firstName: null,
  lastName: null,
  email: null,
  applicantStatus: null,
  applicantCurrentStep: null,
  personalnummer: null,
  invitationStatus: null,
  invitationAttemptCount: null,
  invitationLastAttemptedAt: null,
  invitationSentAt: null,
  latestAttemptStatus: null,
  latestAttemptAt: null,
  category: "action_required",
});

function rowFor(text: string): HTMLElement {
  const row = screen.getByText(text).closest("tr");
  if (!row) throw new Error(`no row for ${text}`);
  return row;
}

beforeEach(() => {
  mockCorrectAction.mockReset();
  mockSendAction.mockReset();
  mockRefresh.mockReset();
});

describe("InvitationTable (Ticket P1-C)", () => {
  test("a sent invitation shows name link, Personalnummer, email, sent timestamp and no resend control", () => {
    render(<InvitationTable items={[item({})]} />);

    const row = rowFor("Eva Muster");
    expect(within(row).getByRole("link", { name: "Eva Muster" })).toHaveAttribute("href", "/office/applicants/a-1");
    expect(within(row).getByText("Personalnr. 100007136")).toBeInTheDocument();
    expect(within(row).getByText("eva@example.invalid")).toBeInTheDocument();
    expect(within(row).getByText("Einladung versendet")).toBeInTheDocument();
    expect(within(row).getByText(/^Versendet 29\.09\.2026/)).toBeInTheDocument();
    expect(within(row).getByText("Onboarding noch nicht begonnen")).toBeInTheDocument();
    expect(within(row).queryByRole("button")).not.toBeInTheDocument();
  });

  test("a failed invitation explains the retry option, keeps the technical state visible and offers Einladung senden", () => {
    render(
      <InvitationTable
        items={[item({ invitationStatus: "failed", invitationErrorCode: "provider_error", invitationSentAt: null, category: "invitation_failed", invitationAttemptCount: 3 })]}
      />,
    );

    const row = rowFor("Eva Muster");
    expect(within(row).getByText("Versand fehlgeschlagen")).toBeInTheDocument();
    expect(within(row).getByText(/nach kurzer Wartezeit erneut gesendet/)).toBeInTheDocument();
    expect(within(row).getByText("Import: imported · Einladung: failed (provider_error)")).toBeInTheDocument();
    expect(within(row).getByText("3 Versuche")).toBeInTheDocument();
    expect(within(row).getAllByRole("button").map((b) => b.textContent)).toEqual(["Einladung senden"]);
  });

  test("identity_conflict is shown clearly with no resolution action", () => {
    render(
      <InvitationTable
        items={[{ ...EMAIL_MISSING, inboundCandidateId: "c-conflict", zvooveResourceId: "100007300", inboundStatus: "identity_conflict", inboundErrorCode: "identity_conflict" }]}
      />,
    );

    const row = rowFor("zvoove-ID 100007300");
    expect(within(row).getByText("Bereits vorhanden (Konflikt)")).toBeInTheDocument();
    expect(within(row).getByText(/nichts automatisch zusammengeführt/)).toBeInTheDocument();
    expect(within(row).queryByRole("button")).not.toBeInTheDocument();
  });

  test.each([
    ["candidate_data_incomplete", "Kandidatendaten unvollständig"],
    ["candidate_not_found", "Kandidat nicht gefunden"],
    ["office_unmapped", "Filiale nicht zugeordnet"],
    ["discovered", "Import läuft"],
  ])("%s is translated to %s", (inboundStatus, label) => {
    render(<InvitationTable items={[{ ...EMAIL_MISSING, inboundStatus, inboundErrorCode: inboundStatus }]} />);
    expect(screen.getByText(label)).toBeInTheDocument();
  });

  test("an imported applicant without a sent invitation yet shows 'Einladung ausstehend'", () => {
    render(<InvitationTable items={[item({ invitationStatus: null, invitationSentAt: null, latestAttemptAt: null, invitationLastAttemptedAt: null, category: "pending" })]} />);
    expect(screen.getByText("Einladung ausstehend")).toBeInTheDocument();
  });

  test("only email_missing rows offer the email form; a successful save shows the result and refreshes", async () => {
    const user = userEvent.setup();
    mockCorrectAction.mockResolvedValue({ success: true, message: "E-Mail-Adresse gespeichert. Bewerbung angelegt." });
    render(<InvitationTable items={[item({}), EMAIL_MISSING]} />);

    expect(screen.getAllByRole("button", { name: "E-Mail-Adresse eintragen" })).toHaveLength(1);
    const row = rowFor("zvoove-ID 100007200");
    expect(within(row).getByText("E-Mail-Adresse fehlt")).toBeInTheDocument();

    await user.click(within(row).getByRole("button", { name: "E-Mail-Adresse eintragen" }));
    await user.type(screen.getByLabelText("E-Mail-Adresse für Kandidat 100007200"), "new@example.invalid");
    await user.click(screen.getByRole("button", { name: "Speichern und importieren" }));

    expect(mockCorrectAction).toHaveBeenCalledTimes(1);
    expect(mockCorrectAction).toHaveBeenCalledWith("c-missing", "new@example.invalid");
    expect(await screen.findByRole("status")).toHaveTextContent("E-Mail-Adresse gespeichert. Bewerbung angelegt.");
    expect(mockRefresh).toHaveBeenCalled();
  });

  test("a refused correction shows the error on the row and keeps the form open", async () => {
    const user = userEvent.setup();
    mockCorrectAction.mockResolvedValue({ success: false, error: "Diese E-Mail-Adresse ist bereits einer anderen Bewerbung zugeordnet." });
    render(<InvitationTable items={[EMAIL_MISSING]} />);

    await user.click(screen.getByRole("button", { name: "E-Mail-Adresse eintragen" }));
    await user.type(screen.getByLabelText("E-Mail-Adresse für Kandidat 100007200"), "taken@example.invalid");
    await user.click(screen.getByRole("button", { name: "Speichern und importieren" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("bereits einer anderen Bewerbung zugeordnet");
    expect(screen.getByLabelText("E-Mail-Adresse für Kandidat 100007200")).toBeInTheDocument();
  });

  test("a previous Office correction is shown and prefilled", async () => {
    const user = userEvent.setup();
    render(<InvitationTable items={[{ ...EMAIL_MISSING, correctedEmail: "earlier@example.invalid", correctedByName: "Anna Office" }]} />);

    expect(screen.getByText("E-Mail ergänzt – Import ausstehend")).toBeInTheDocument();
    expect(screen.getByText("im Office eingetragen von Anna Office")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "E-Mail-Adresse eintragen" }));
    expect(screen.getByLabelText("E-Mail-Adresse für Kandidat 100007200")).toHaveValue("earlier@example.invalid");
  });
  test("Einladung senden is offered for a pending invitation and shows the action's result on the row", async () => {
    const user = userEvent.setup();
    mockSendAction.mockResolvedValue({ success: true, message: "Die Einladung wurde versendet." });
    render(<InvitationTable items={[item({ invitationStatus: "pending", invitationSentAt: null, latestAttemptAt: null, invitationLastAttemptedAt: null, category: "pending" })]} />);

    await user.click(screen.getByRole("button", { name: "Einladung senden" }));

    expect(mockSendAction).toHaveBeenCalledTimes(1);
    expect(mockSendAction).toHaveBeenCalledWith("a-1");
    expect(await screen.findByRole("status")).toHaveTextContent("Die Einladung wurde versendet.");
  });

  test.each([
    ["sent", {}],
    ["claimed", { invitationStatus: "claimed" }],
    ["blocked_data", { invitationStatus: "blocked_data" }],
    ["submitted applicant", { invitationStatus: "pending", applicantStatus: "submitted" }],
    ["no longer eligible", { invitationStatus: "failed", invitationErrorCode: "applicant_no_longer_eligible" }],
  ] as const)("no Einladung senden for %s", (_label, overrides) => {
    render(<InvitationTable items={[item(overrides as Partial<OfficeInvitationListItem>)]} />);
    expect(screen.queryByRole("button", { name: "Einladung senden" })).not.toBeInTheDocument();
  });
});
