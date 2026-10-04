// @vitest-environment jsdom
import { describe, expect, test, vi, beforeEach } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { OfficeInvitationListItem } from "@/lib/office/invitations-service";

const { mockCorrectAction, mockSendAction, mockRefresh, mockCorrectApplicant, mockResend, mockReminder } = vi.hoisted(() => ({
  mockReminder: vi.fn(),
  mockCorrectAction: vi.fn(),
  mockSendAction: vi.fn(),
  mockRefresh: vi.fn(),
  mockCorrectApplicant: vi.fn(),
  mockResend: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: mockRefresh, push: vi.fn() }),
}));
vi.mock("@/app/office/(dashboard)/invitations/actions", () => ({
  correctInboundEmailAction: mockCorrectAction,
  sendInvitationAction: mockSendAction,
  correctApplicantEmailAction: mockCorrectApplicant,
  resendInvitationAction: mockResend,
  sendInvitationReminderAction: mockReminder,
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
    correctionKind: null,
    onboardingStarted: false,
    emailCorrectedAfterSent: false,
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
  mockCorrectApplicant.mockReset();
  mockResend.mockReset();
  mockReminder.mockReset();
  mockRefresh.mockReset();
});

describe("InvitationTable (Ticket P1-C)", () => {
  test("a sent invitation shows name link, Personalnummer, email, sent timestamp and no resend control", () => {
    render(<InvitationTable items={[item({})]} />);

    const row = rowFor("Eva Muster");
    expect(within(row).getByRole("link", { name: "Eva Muster" })).toHaveAttribute("href", "/office/applicants/a-1?from=invitations");
    expect(within(row).getByText("Personalnr. 100007136")).toBeInTheDocument();
    expect(within(row).getByText("eva@example.invalid")).toBeInTheDocument();
    expect(within(row).getByText("Einladung versendet")).toBeInTheDocument();
    expect(within(row).getByText(/^Versendet 29\.09\.2026/)).toBeInTheDocument();
    expect(within(row).getByText("Onboarding noch nicht begonnen")).toBeInTheDocument();
    // A sent invitation is never offered for sending again; only the explicit email correction and the
    // manual reminder (Erinnerung column) are available.
    expect(within(row).getAllByRole("button").map((b) => b.textContent)).toEqual(["E-Mail korrigieren", "Erinnern"]);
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
    expect(within(row).getAllByRole("button").map((b) => b.textContent)).toEqual(["E-Mail korrigieren", "Einladung senden"]);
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
  describe("E-Mail korrigieren (imported applicant)", () => {
    const PENDING = item({
      invitationStatus: "pending",
      invitationSentAt: null,
      latestAttemptAt: null,
      invitationLastAttemptedAt: null,
      category: "pending",
    });

    test("clicking the email does nothing; the explicit button opens the form showing the current address, Cancel closes it", async () => {
      const user = userEvent.setup();
      render(<InvitationTable items={[PENDING]} />);

      await user.click(screen.getByText("eva@example.invalid"));
      expect(screen.queryByLabelText("Neue E-Mail-Adresse")).not.toBeInTheDocument();

      await user.click(screen.getByRole("button", { name: "E-Mail korrigieren" }));
      expect(screen.getByText("Aktuelle E-Mail-Adresse:", { exact: false })).toHaveTextContent("eva@example.invalid");
      expect(screen.getByLabelText("Neue E-Mail-Adresse")).toHaveValue("");
      expect(screen.getByText(/Beim Speichern wird keine Einladung versendet/)).toBeInTheDocument();

      await user.click(screen.getByRole("button", { name: "Abbrechen" }));
      expect(screen.queryByLabelText("Neue E-Mail-Adresse")).not.toBeInTheDocument();
      expect(mockCorrectApplicant).not.toHaveBeenCalled();
    });

    test("a successful correction shows the new address immediately and offers the existing explicit send", async () => {
      const user = userEvent.setup();
      mockCorrectApplicant.mockResolvedValue({
        success: true,
        email: "richtig@example.invalid",
        resendAvailable: false,
        message: "E-Mail-Adresse korrigiert. Es wurde keine Einladung versendet.",
      });
      render(<InvitationTable items={[PENDING]} />);

      await user.click(screen.getByRole("button", { name: "E-Mail korrigieren" }));
      await user.type(screen.getByLabelText("Neue E-Mail-Adresse"), "richtig@example.invalid");
      await user.click(screen.getByRole("button", { name: "Korrektur speichern" }));

      expect(mockCorrectApplicant).toHaveBeenCalledWith("c-1", "richtig@example.invalid");
      expect(await screen.findByText("richtig@example.invalid")).toBeInTheDocument();
      expect(screen.queryByText("eva@example.invalid")).not.toBeInTheDocument();
      expect(screen.getByRole("status")).toHaveTextContent("keine Einladung versendet");
      expect(screen.getByRole("button", { name: "Einladung senden" })).toBeInTheDocument();
      expect(mockSendAction).not.toHaveBeenCalled();
    });

    test("a refused correction keeps the old address and shows the error", async () => {
      const user = userEvent.setup();
      mockCorrectApplicant.mockResolvedValue({ success: false, error: "Diese E-Mail-Adresse ist bereits einer anderen Bewerbung zugeordnet." });
      render(<InvitationTable items={[PENDING]} />);

      await user.click(screen.getByRole("button", { name: "E-Mail korrigieren" }));
      await user.type(screen.getByLabelText("Neue E-Mail-Adresse"), "vergeben@example.invalid");
      await user.click(screen.getByRole("button", { name: "Korrektur speichern" }));

      expect(await screen.findByRole("alert")).toHaveTextContent("bereits einer anderen Bewerbung zugeordnet");
      expect(screen.getAllByText("eva@example.invalid").length).toBeGreaterThan(0);
    });

    test("invitation already sent: the form warns that nothing is resent; afterwards only an explicit 'Neue Einladung senden' is offered", async () => {
      const user = userEvent.setup();
      mockCorrectApplicant.mockResolvedValue({
        success: true,
        email: "richtig@example.invalid",
        resendAvailable: true,
        message: "E-Mail-Adresse korrigiert. Es wurde keine neue Einladung versendet.",
      });
      mockResend.mockResolvedValue({ success: true, message: "Die Einladung wurde versendet." });
      render(<InvitationTable items={[item({})]} />);

      await user.click(screen.getByRole("button", { name: "E-Mail korrigieren" }));
      expect(screen.getByText(/Es wird nicht automatisch eine neue Einladung versendet/)).toBeInTheDocument();
      await user.type(screen.getByLabelText("Neue E-Mail-Adresse"), "richtig@example.invalid");
      await user.click(screen.getByRole("button", { name: "Korrektur speichern" }));

      expect(await screen.findByText("richtig@example.invalid")).toBeInTheDocument();
      expect(mockResend).not.toHaveBeenCalled();
      await user.click(screen.getByRole("button", { name: "Neue Einladung senden" }));
      expect(mockResend).toHaveBeenCalledTimes(1);
      expect(mockResend).toHaveBeenCalledWith("c-1");
      expect(await screen.findByRole("status")).toHaveTextContent("Die Einladung wurde versendet.");
      expect(screen.queryByRole("button", { name: "Neue Einladung senden" })).not.toBeInTheDocument();
    });

    test("server data already showing a correction after the send offers the resend", () => {
      render(<InvitationTable items={[item({ emailCorrectedAfterSent: true, correctionKind: "applicant_email", correctedByName: "Anna" })]} />);
      expect(screen.getByRole("button", { name: "Neue Einladung senden" })).toBeInTheDocument();
      expect(screen.getByText("im Office korrigiert von Anna")).toBeInTheDocument();
    });

    test.each([
      ["onboarding started", { onboardingStarted: true }, /nur über den Support/],
      ["invitation being sent", { invitationStatus: "claimed" }, /gerade versendet/],
    ] as const)("%s: no correction offered, reason shown", (_label, overrides, reason) => {
      render(<InvitationTable items={[item(overrides as Partial<OfficeInvitationListItem>)]} />);
      expect(screen.queryByRole("button", { name: "E-Mail korrigieren" })).not.toBeInTheDocument();
      expect(screen.getAllByText(reason).length).toBeGreaterThan(0);
    });

    const SUPPORT_MESSAGE = "E-Mail-Korrektur nur über den Support: das Onboarding wurde bereits begonnen.";

    test("not started: correction offered, no support message, Onboarding says not started", () => {
      render(<InvitationTable items={[item({})]} />);
      const row = rowFor("Eva Muster");
      expect(within(row).getByRole("button", { name: "E-Mail korrigieren" })).toBeInTheDocument();
      expect(within(row).queryByText(SUPPORT_MESSAGE)).not.toBeInTheDocument();
      expect(within(row).getByText("Onboarding noch nicht begonnen")).toBeInTheDocument();
    });

    test("started via consumed resume link at step 1: support message and 'Onboarding begonnen', never 'noch nicht begonnen'", () => {
      render(<InvitationTable items={[item({ onboardingStarted: true, applicantCurrentStep: 1 })]} />);
      const row = rowFor("Eva Muster");
      expect(within(row).queryByRole("button", { name: "E-Mail korrigieren" })).not.toBeInTheDocument();
      expect(within(row).getByText(SUPPORT_MESSAGE)).toBeInTheDocument();
      expect(within(row).getByText("Onboarding begonnen")).toBeInTheDocument();
      expect(within(row).queryByText("Onboarding noch nicht begonnen")).not.toBeInTheDocument();
    });

    test("started via step > 1: support message and 'Onboarding begonnen'", () => {
      render(<InvitationTable items={[item({ onboardingStarted: true, applicantCurrentStep: 4 })]} />);
      const row = rowFor("Eva Muster");
      expect(within(row).getByText(SUPPORT_MESSAGE)).toBeInTheDocument();
      expect(within(row).getByText("Onboarding begonnen")).toBeInTheDocument();
    });

    test.each([
      ["submitted", "Eingereicht"],
      ["completed", "Abgeschlossen"],
      ["archived", "Archiviert"],
    ] as const)("%s: no correction action, no support message, Onboarding shows the status", (applicantStatus, label) => {
      render(<InvitationTable items={[item({ applicantStatus, onboardingStarted: true, applicantCurrentStep: 6 })]} />);
      const row = rowFor("Eva Muster");
      expect(within(row).queryByRole("button", { name: "E-Mail korrigieren" })).not.toBeInTheDocument();
      expect(within(row).queryByText(/nur über den Support/)).not.toBeInTheDocument();
      expect(within(row).getByText(label)).toBeInTheDocument();
      expect(within(row).getByText("eva@example.invalid")).toBeInTheDocument();
    });

    test.each([
      ["not started", {}],
      ["started at step 1", { onboardingStarted: true, applicantCurrentStep: 1 }],
      ["started at step 3", { onboardingStarted: true, applicantCurrentStep: 3 }],
      ["step 3 without server flag", { onboardingStarted: false, applicantCurrentStep: 3 }],
      ["submitted", { applicantStatus: "submitted", onboardingStarted: true }],
      ["invitation being sent", { invitationStatus: "claimed" }],
    ] as const)("regression (%s): a row never shows both 'noch nicht begonnen' and 'bereits begonnen'", (_label, overrides) => {
      render(<InvitationTable items={[item(overrides as Partial<OfficeInvitationListItem>)]} />);
      const text = rowFor("Eva Muster").textContent ?? "";
      expect(text.includes("Onboarding noch nicht begonnen") && text.includes("das Onboarding wurde bereits begonnen")).toBe(false);
    });

    test("identity_conflict and email_missing are not edited through this form", () => {
      render(
        <InvitationTable
          items={[
            { ...EMAIL_MISSING, inboundCandidateId: "c-conflict", zvooveResourceId: "100007300", inboundStatus: "identity_conflict" },
            EMAIL_MISSING,
          ]}
        />,
      );
      expect(screen.queryByRole("button", { name: "E-Mail korrigieren" })).not.toBeInTheDocument();
      expect(screen.getAllByRole("button", { name: "E-Mail-Adresse eintragen" })).toHaveLength(1);
    });
  });
});

describe("InvitationTable: Erinnerung column", () => {
  test("has the seventh column header 'Erinnerung'", () => {
    render(<InvitationTable items={[item({})]} />);
    const headers = screen.getAllByRole("columnheader").map((h) => h.textContent);
    expect(headers).toHaveLength(7);
    expect(headers[6]).toBe("Erinnerung");
  });

  test("Erinnern is available right after the invitation was sent, with no waiting period", () => {
    render(<InvitationTable items={[item({ invitationSentAt: new Date().toISOString() })]} />);
    expect(within(rowFor("Eva Muster")).getByRole("button", { name: "Erinnern" })).toBeInTheDocument();
  });

  test("email corrected after the send: no Erinnern, 'Neue Einladung senden' offered instead", () => {
    render(<InvitationTable items={[item({ emailCorrectedAfterSent: true, correctionKind: "applicant_email" })]} />);
    const row = rowFor("Eva Muster");
    expect(within(row).queryByRole("button", { name: "Erinnern" })).not.toBeInTheDocument();
    expect(within(row).getByRole("button", { name: "Neue Einladung senden" })).toBeInTheDocument();
  });

  test("Erinnern is also available for an applicant who started but has not submitted", () => {
    render(<InvitationTable items={[item({ onboardingStarted: true, applicantCurrentStep: 3 })]} />);
    expect(within(rowFor("Eva Muster")).getByRole("button", { name: "Erinnern" })).toBeInTheDocument();
  });

  test.each([
    ["submitted", { applicantStatus: "submitted" }],
    ["completed", { applicantStatus: "completed" }],
    ["archived", { applicantStatus: "archived" }],
    ["invitation pending", { invitationStatus: "pending", invitationSentAt: null }],
    ["invitation failed", { invitationStatus: "failed" }],
    ["not imported", { inboundStatus: "email_missing", applicantId: null }],
  ] as const)("%s: no Erinnern action", (_label, overrides) => {
    render(<InvitationTable items={[item(overrides as Partial<OfficeInvitationListItem>)]} />);
    expect(screen.queryByRole("button", { name: "Erinnern" })).not.toBeInTheDocument();
  });

  test("clicking sends once for that candidate and shows the success notice on the row", async () => {
    const user = userEvent.setup();
    mockReminder.mockResolvedValue({ success: true, message: "Die Erinnerung wurde versendet." });
    render(<InvitationTable items={[item({})]} />);

    await user.click(screen.getByRole("button", { name: "Erinnern" }));

    expect(mockReminder).toHaveBeenCalledTimes(1);
    expect(mockReminder).toHaveBeenCalledWith("c-1");
    expect(await screen.findByRole("status")).toHaveTextContent("Die Erinnerung wurde versendet.");
    expect(mockRefresh).toHaveBeenCalled();
  });

  test("a failure is shown as an error alert, never as success", async () => {
    const user = userEvent.setup();
    mockReminder.mockResolvedValue({ success: false, error: "Der Versand der Erinnerung ist fehlgeschlagen." });
    render(<InvitationTable items={[item({})]} />);

    await user.click(screen.getByRole("button", { name: "Erinnern" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Der Versand der Erinnerung ist fehlgeschlagen.");
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  test("a double click while the send runs triggers exactly one action and the button is disabled", async () => {
    const user = userEvent.setup();
    let resolve!: (value: unknown) => void;
    mockReminder.mockReturnValue(new Promise((r) => (resolve = r)));
    render(<InvitationTable items={[item({})]} />);

    await user.dblClick(screen.getByRole("button", { name: "Erinnern" }));

    expect(mockReminder).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Wird gesendet …" })).toBeDisabled();
    resolve({ success: true, message: "ok" });
    expect(await screen.findByRole("button", { name: "Erinnern" })).toBeEnabled();
  });
});
