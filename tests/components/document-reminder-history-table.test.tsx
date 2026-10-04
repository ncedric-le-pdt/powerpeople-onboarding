// @vitest-environment jsdom
import { describe, expect, test } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { DocumentReminderHistoryTable } from "@/components/office/document-reminder-history-table";
import type { OfficeDocumentReminderHistoryListItem } from "@/lib/office/document-reminder-service";

const AUTOMATIC_ITEM: OfficeDocumentReminderHistoryListItem = {
  reminderId: "rrrrrrrr-1111-1111-1111-111111111111",
  applicantId: "11111111-1111-1111-1111-111111111111",
  firstName: "Anna",
  lastName: "Muster",
  reminderType: "automatic_reminder",
  status: "sent",
  recipientEmail: "anna@example.invalid",
  missingDocumentLabels: ["Ausweisdokument"],
  sentByName: null,
  createdAt: "2026-08-16T10:00:00Z",
  sentAt: "2026-08-16T10:00:00Z",
};

const MANUAL_ITEM: OfficeDocumentReminderHistoryListItem = {
  reminderId: "rrrrrrrr-2222-2222-2222-222222222222",
  applicantId: "22222222-2222-2222-2222-222222222222",
  firstName: "Bernd",
  lastName: "Zwei",
  reminderType: "office_missing_documents_request",
  status: "sent",
  recipientEmail: "bernd@example.invalid",
  missingDocumentLabels: ["Arbeitserlaubnis", "Aufenthaltstitel"],
  sentByName: "Sabine Büro",
  createdAt: "2026-08-17T09:00:00Z",
  sentAt: "2026-08-17T09:00:00Z",
};

describe("DocumentReminderHistoryTable", () => {
  test("renders an empty table (header only) when items is empty", () => {
    render(<DocumentReminderHistoryTable items={[]} />);

    expect(screen.getByRole("table")).toBeInTheDocument();
    expect(screen.queryAllByRole("row")).toHaveLength(1); // header row only
  });

  test("an automatic entry shows its type, status, missing documents, and 'Automatisch' as trigger — not attributed to any office user", () => {
    render(<DocumentReminderHistoryTable items={[AUTOMATIC_ITEM]} />);

    const row = screen.getByRole("row", { name: /Anna Muster/ });
    expect(within(row).getByText("Automatische Erinnerung")).toBeInTheDocument();
    expect(within(row).getByText("Gesendet")).toBeInTheDocument();
    expect(within(row).getByText("Ausweisdokument")).toBeInTheDocument();
    expect(within(row).getByText("anna@example.invalid")).toBeInTheDocument();
    expect(within(row).getByText("Automatisch")).toBeInTheDocument();
  });

  test("a manual entry shows its type as 'Nachreichung' and the office user's name as trigger", () => {
    render(<DocumentReminderHistoryTable items={[MANUAL_ITEM]} />);

    const row = screen.getByRole("row", { name: /Bernd Zwei/ });
    expect(within(row).getByText("Nachreichung")).toBeInTheDocument();
    expect(within(row).getByText("Sabine Büro")).toBeInTheDocument();
    expect(within(row).getByText("Arbeitserlaubnis, Aufenthaltstitel")).toBeInTheDocument();
  });

  test("a manual entry whose office account no longer resolves falls back to a placeholder, never a raw id", () => {
    render(<DocumentReminderHistoryTable items={[{ ...MANUAL_ITEM, sentByName: null }]} />);

    const row = screen.getByRole("row", { name: /Bernd Zwei/ });
    expect(within(row).getByText("Unbekannt")).toBeInTheDocument();
    expect(row.textContent).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/);
  });

  test("a failed attempt is clearly labeled Fehlgeschlagen", () => {
    render(<DocumentReminderHistoryTable items={[{ ...AUTOMATIC_ITEM, status: "failed", sentAt: null }]} />);

    const row = screen.getByRole("row", { name: /Anna Muster/ });
    expect(within(row).getByText("Fehlgeschlagen")).toBeInTheDocument();
  });

  test("the applicant name links to that applicant's detail page", () => {
    render(<DocumentReminderHistoryTable items={[AUTOMATIC_ITEM]} />);

    const link = screen.getByRole("link", { name: "Anna Muster" });
    expect(link).toHaveAttribute("href", "/office/applicants/11111111-1111-1111-1111-111111111111?from=communication-history");
  });

  test("two entries render independently, each linking to their own applicant", () => {
    render(<DocumentReminderHistoryTable items={[AUTOMATIC_ITEM, MANUAL_ITEM]} />);

    expect(screen.getByRole("link", { name: "Anna Muster" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Bernd Zwei" })).toBeInTheDocument();
  });

  const INVITATION_ITEM: OfficeDocumentReminderHistoryListItem = {
    reminderId: "rrrrrrrr-3333-3333-3333-333333333333",
    applicantId: "33333333-3333-3333-3333-333333333333",
    firstName: "Clara",
    lastName: "Drei",
    reminderType: "invitation_reminder",
    status: "sent",
    recipientEmail: "clara@example.invalid",
    missingDocumentLabels: [],
    sentByName: "Sabine Büro",
    createdAt: "2026-08-18T09:00:00Z",
    sentAt: "2026-08-18T09:00:00Z",
  };

  test("an Einladungs-Erinnerung shows its own label as a small badge, the office user and no document list", () => {
    render(<DocumentReminderHistoryTable items={[INVITATION_ITEM]} />);

    const row = screen.getByRole("row", { name: /Clara Drei/ });
    const badge = within(row).getByText("Einladungs-Erinnerung");
    expect(badge.className).toContain("rounded-full");
    expect(badge.className).toContain("bg-sky-50");
    expect(within(row).getByText("Sabine Büro")).toBeInTheDocument();
    expect(within(row).getByText("Gesendet")).toBeInTheDocument();
    expect(within(row).getByText("–")).toBeInTheDocument();
  });

  test("a failed Einladungs-Erinnerung is labeled Fehlgeschlagen, not shown as sent", () => {
    render(<DocumentReminderHistoryTable items={[{ ...INVITATION_ITEM, status: "failed", sentAt: null }]} />);

    const row = screen.getByRole("row", { name: /Clara Drei/ });
    expect(within(row).getByText("Fehlgeschlagen")).toBeInTheDocument();
    expect(within(row).queryByText("Gesendet")).not.toBeInTheDocument();
  });

  test("Nachreichung and Automatische Erinnerung keep their plain-text rendering (no badge)", () => {
    render(<DocumentReminderHistoryTable items={[AUTOMATIC_ITEM, MANUAL_ITEM]} />);

    for (const [name, label] of [
      [/Anna Muster/, "Automatische Erinnerung"],
      [/Bernd Zwei/, "Nachreichung"],
    ] as const) {
      const cell = within(screen.getByRole("row", { name })).getByText(label);
      expect(cell.tagName).toBe("TD");
      expect(cell.className).not.toContain("bg-sky-50");
    }
  });
});
