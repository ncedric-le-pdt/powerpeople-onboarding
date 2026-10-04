// @vitest-environment jsdom
import { describe, expect, test, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DocumentReminderHistoryDialog } from "@/components/office/document-reminder-history-dialog";
import type { OfficeDocumentReminderEntry } from "@/lib/office/document-reminder-service";

const { getDocumentReminderHistoryActionMock } = vi.hoisted(() => ({
  getDocumentReminderHistoryActionMock: vi.fn(),
}));

vi.mock("@/app/office/(dashboard)/applicants/[applicantId]/actions", () => ({
  getDocumentReminderHistoryAction: getDocumentReminderHistoryActionMock,
}));

const APPLICANT_ID = "77777777-7777-7777-7777-777777777777";

const AUTOMATIC_ENTRY: OfficeDocumentReminderEntry = {
  reminderId: "rrrrrrrr-1111-1111-1111-111111111111",
  reminderType: "automatic_reminder",
  status: "sent",
  sentByName: null,
  recipientEmail: "anna@example.invalid",
  missingDocumentLabels: ["Ausweisdokument"],
  createdAt: "2026-08-16T10:00:00Z",
  sentAt: "2026-08-16T10:00:00Z",
};

const MANUAL_ENTRY: OfficeDocumentReminderEntry = {
  reminderId: "rrrrrrrr-2222-2222-2222-222222222222",
  reminderType: "office_missing_documents_request",
  status: "sent",
  sentByName: "Sabine Büro",
  recipientEmail: "anna@example.invalid",
  missingDocumentLabels: ["Arbeitserlaubnis", "Aufenthaltstitel"],
  createdAt: "2026-08-17T09:00:00Z",
  sentAt: "2026-08-17T09:00:00Z",
};

describe("DocumentReminderHistoryDialog", () => {
  test("renders the Kommunikationsverlauf trigger button", () => {
    render(<DocumentReminderHistoryDialog applicantId={APPLICANT_ID} />);
    expect(screen.getByRole("button", { name: "Kommunikationsverlauf" })).toBeInTheDocument();
  });

  test("clicking the trigger calls the action with the applicantId", async () => {
    const user = userEvent.setup();
    getDocumentReminderHistoryActionMock.mockResolvedValue({ success: true, entries: [] });

    render(<DocumentReminderHistoryDialog applicantId={APPLICANT_ID} />);
    await user.click(screen.getByRole("button", { name: "Kommunikationsverlauf" }));

    expect(getDocumentReminderHistoryActionMock).toHaveBeenCalledWith(APPLICANT_ID);
  });

  test("shows a clear empty state when nothing has ever been sent", async () => {
    const user = userEvent.setup();
    getDocumentReminderHistoryActionMock.mockResolvedValue({ success: true, entries: [] });

    render(<DocumentReminderHistoryDialog applicantId={APPLICANT_ID} />);
    await user.click(screen.getByRole("button", { name: "Kommunikationsverlauf" }));

    expect(
      await screen.findByText("Für diese:n Bewerber:in wurde noch keine Erinnerung oder Nachreichung angefordert."),
    ).toBeInTheDocument();
  });

  test("an automatic entry is labeled as automatic, not attributed to any office user", async () => {
    const user = userEvent.setup();
    getDocumentReminderHistoryActionMock.mockResolvedValue({ success: true, entries: [AUTOMATIC_ENTRY] });

    render(<DocumentReminderHistoryDialog applicantId={APPLICANT_ID} />);
    await user.click(screen.getByRole("button", { name: "Kommunikationsverlauf" }));

    const item = await screen.findByText("Ausweisdokument", { exact: false });
    const row = item.closest("li")!;
    expect(row).toHaveTextContent("Automatische Erinnerung");
    expect(row).toHaveTextContent("anna@example.invalid");
    expect(row).not.toHaveTextContent("Unbekannt");
  });

  test("a manual entry shows who sent it and every requested document", async () => {
    const user = userEvent.setup();
    getDocumentReminderHistoryActionMock.mockResolvedValue({ success: true, entries: [MANUAL_ENTRY] });

    render(<DocumentReminderHistoryDialog applicantId={APPLICANT_ID} />);
    await user.click(screen.getByRole("button", { name: "Kommunikationsverlauf" }));

    const row = (await screen.findByText(/Sabine Büro/)).closest("li")!;
    expect(row).toHaveTextContent("Sabine Büro");
    expect(row).toHaveTextContent("Arbeitserlaubnis");
    expect(row).toHaveTextContent("Aufenthaltstitel");
  });

  test("a manual entry whose office account no longer resolves falls back to a placeholder, never a raw id", async () => {
    const user = userEvent.setup();
    getDocumentReminderHistoryActionMock.mockResolvedValue({
      success: true,
      entries: [{ ...MANUAL_ENTRY, sentByName: null }],
    });

    render(<DocumentReminderHistoryDialog applicantId={APPLICANT_ID} />);
    await user.click(screen.getByRole("button", { name: "Kommunikationsverlauf" }));

    const row = (await screen.findByText(/Unbekannt/)).closest("li")!;
    expect(row).toHaveTextContent("Unbekannt");
    expect(row.textContent).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}/);
  });

  test("entries render newest first, exactly as returned by the action", async () => {
    const user = userEvent.setup();
    getDocumentReminderHistoryActionMock.mockResolvedValue({
      success: true,
      entries: [MANUAL_ENTRY, AUTOMATIC_ENTRY],
    });

    render(<DocumentReminderHistoryDialog applicantId={APPLICANT_ID} />);
    await user.click(screen.getByRole("button", { name: "Kommunikationsverlauf" }));

    const items = await screen.findAllByRole("listitem");
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent("Sabine Büro");
    expect(items[1]).toHaveTextContent("Automatische Erinnerung");
  });

  test("a sent entry shows no separate status line — the absence of one already means success", async () => {
    const user = userEvent.setup();
    getDocumentReminderHistoryActionMock.mockResolvedValue({ success: true, entries: [AUTOMATIC_ENTRY] });

    render(<DocumentReminderHistoryDialog applicantId={APPLICANT_ID} />);
    await user.click(screen.getByRole("button", { name: "Kommunikationsverlauf" }));

    const row = (await screen.findByText("Ausweisdokument", { exact: false })).closest("li")!;
    expect(row).not.toHaveTextContent("Status:");
  });

  test("a failed automatic attempt is clearly labeled, not shown as if it had succeeded", async () => {
    const user = userEvent.setup();
    getDocumentReminderHistoryActionMock.mockResolvedValue({
      success: true,
      entries: [{ ...AUTOMATIC_ENTRY, status: "failed", sentAt: null }],
    });

    render(<DocumentReminderHistoryDialog applicantId={APPLICANT_ID} />);
    await user.click(screen.getByRole("button", { name: "Kommunikationsverlauf" }));

    const row = (await screen.findByText("Ausweisdokument", { exact: false })).closest("li")!;
    expect(row).toHaveTextContent("Fehlgeschlagen");
    // The date shown is still createdAt (when the attempt happened),
    // not a blank/broken render just because sentAt is null.
    expect(row).toHaveTextContent("16.08.2026");
  });

  test("a still-claimed (in-flight) attempt is labeled distinctly from a sent or failed one", async () => {
    const user = userEvent.setup();
    getDocumentReminderHistoryActionMock.mockResolvedValue({
      success: true,
      entries: [{ ...AUTOMATIC_ENTRY, status: "claimed", sentAt: null }],
    });

    render(<DocumentReminderHistoryDialog applicantId={APPLICANT_ID} />);
    await user.click(screen.getByRole("button", { name: "Kommunikationsverlauf" }));

    const row = (await screen.findByText("Ausweisdokument", { exact: false })).closest("li")!;
    expect(row).toHaveTextContent("Wird gesendet");
  });

  test("an error result shows a safe error message", async () => {
    const user = userEvent.setup();
    getDocumentReminderHistoryActionMock.mockResolvedValue({
      success: false,
      error: "Der Kommunikationsverlauf konnte nicht geladen werden. Bitte versuchen Sie es erneut.",
    });

    render(<DocumentReminderHistoryDialog applicantId={APPLICANT_ID} />);
    await user.click(screen.getByRole("button", { name: "Kommunikationsverlauf" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("konnte nicht geladen werden");
  });

  test("the dialog is a real <dialog> element and closes via its Schließen button", async () => {
    const user = userEvent.setup();
    getDocumentReminderHistoryActionMock.mockResolvedValue({ success: true, entries: [] });

    render(<DocumentReminderHistoryDialog applicantId={APPLICANT_ID} />);
    await user.click(screen.getByRole("button", { name: "Kommunikationsverlauf" }));
    await screen.findByText("Für diese:n Bewerber:in wurde noch keine Erinnerung oder Nachreichung angefordert.");

    const dialog = document.querySelector("dialog");
    expect(dialog).toHaveAttribute("open");

    await user.click(screen.getByRole("button", { name: "Schließen" }));
    expect(dialog).not.toHaveAttribute("open");
  });

  test("an Einladungs-Erinnerung entry is badged, attributed to the sender, and lists no requested documents", async () => {
    const user = userEvent.setup();
    getDocumentReminderHistoryActionMock.mockResolvedValue({
      success: true,
      entries: [
        {
          reminderId: "rrrrrrrr-3333-3333-3333-333333333333",
          reminderType: "invitation_reminder",
          status: "sent",
          sentByName: "Sabine Büro",
          recipientEmail: "anna@example.invalid",
          missingDocumentLabels: [],
          createdAt: "2026-08-18T09:00:00Z",
          sentAt: "2026-08-18T09:00:00Z",
        },
      ],
    });

    render(<DocumentReminderHistoryDialog applicantId={APPLICANT_ID} />);
    await user.click(screen.getByRole("button", { name: "Kommunikationsverlauf" }));

    const label = await screen.findByText("Einladungs-Erinnerung von Sabine Büro");
    expect(label.className).toContain("bg-sky-50");
    expect(screen.queryByText(/Angeforderte Dokumente/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Status:/)).not.toBeInTheDocument();
  });

  test("a failed Einladungs-Erinnerung shows its failed status instead of looking sent", async () => {
    const user = userEvent.setup();
    getDocumentReminderHistoryActionMock.mockResolvedValue({
      success: true,
      entries: [
        {
          reminderId: "rrrrrrrr-4444-4444-4444-444444444444",
          reminderType: "invitation_reminder",
          status: "failed",
          sentByName: "Sabine Büro",
          recipientEmail: "anna@example.invalid",
          missingDocumentLabels: [],
          createdAt: "2026-08-18T09:00:00Z",
          sentAt: null,
        },
      ],
    });

    render(<DocumentReminderHistoryDialog applicantId={APPLICANT_ID} />);
    await user.click(screen.getByRole("button", { name: "Kommunikationsverlauf" }));

    expect(await screen.findByText("Status: Fehlgeschlagen")).toBeInTheDocument();
  });

  test("Nachreichung and Automatische Erinnerung entries keep their plain label (no badge)", async () => {
    const user = userEvent.setup();
    getDocumentReminderHistoryActionMock.mockResolvedValue({ success: true, entries: [AUTOMATIC_ENTRY, MANUAL_ENTRY] });

    render(<DocumentReminderHistoryDialog applicantId={APPLICANT_ID} />);
    await user.click(screen.getByRole("button", { name: "Kommunikationsverlauf" }));

    expect((await screen.findByText("Automatische Erinnerung")).className).not.toContain("bg-sky-50");
    expect(screen.getByText("Nachreichung angefordert von Sabine Büro").className).not.toContain("bg-sky-50");
    expect(screen.getByText("Angeforderte Dokumente: Ausweisdokument")).toBeInTheDocument();
  });
});
