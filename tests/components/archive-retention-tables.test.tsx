// @vitest-environment jsdom
import { describe, expect, test, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { ArchiveTable } from "@/components/office/archive-table";
import { RetentionTable } from "@/components/office/retention-table";
import { DeletionReviewTable } from "@/components/office/deletion-review-table";
import type { ArchivedApplicantItem } from "@/lib/office/archive-service";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock("@/app/office/(dashboard)/archive/actions", () => ({
  restoreApplicantAction: vi.fn(),
  resolveRetentionReviewAction: vi.fn(),
}));

const BASE: ArchivedApplicantItem = {
  applicantId: "11111111-1111-1111-1111-111111111111",
  firstName: "Anna",
  lastName: "Muster",
  email: "anna@example.invalid",
  branch: "Mannheim",
  personalnummer: "100123",
  operationalOutcome: "active",
  exported: true,
  exportedAt: "2026-10-01T10:00:00Z",
  archivedAt: "2026-10-10T10:00:00Z",
  lifecycleStage: "retention",
  inactivityDays: 41,
  creditedArchiveDays: 36,
  remainingArchiveDays: 0,
  archiveSource: "auto_export",
  retentionReviewDueAt: "2026-11-09T10:00:00Z",
  retentionStatus: "due",
  retentionHandedOffAt: null,
  archiveReason: null,
  reactivationCount: 0,
  lastReactivationType: null,
  daysArchived: 41,
  handoffStatus: "blocked_hold",
  handoffAssessedAt: "2026-11-09T11:00:00Z",
  activeHolds: 1,
  openIssues: [
    { source: "document", documentType: "infection_protection_instruction", state: "missing", reason: "missing", since: null },
    { source: "information_request", documentType: null, state: "answered", reason: "answered_unresolved", since: null },
  ],
  reviewStatus: "open",
  reviewHistory: [],
};

describe("Archiv table", () => {
  test("shows days in archive, whether documents are open, the review status and Wiederherstellen", () => {
    render(<ArchiveTable items={[BASE]} />);
    const row = screen.getByRole("row", { name: /Anna Muster/ });
    expect(row).toHaveTextContent("41 Tage im Archiv");
    expect(row).toHaveTextContent("Infektionsschutz");
    expect(row).toHaveTextContent("Informationsanfrage beantwortet");
    expect(row).toHaveTextContent("Prüfung offen");
    expect(within(row).getByRole("button", { name: "Anna Muster wiederherstellen" })).toBeInTheDocument();
  });

  test("an applicant without open items says so and shows no review", () => {
    render(<ArchiveTable items={[{ ...BASE, openIssues: [], reviewStatus: "none", daysArchived: 1 }]} />);
    const row = screen.getByRole("row", { name: /Anna Muster/ });
    expect(row).toHaveTextContent("Keine offenen Unterlagen");
    expect(row).toHaveTextContent("1 Tag im Archiv");
    expect(row).not.toHaveTextContent("Prüfung offen");
  });

  test("completed reviews are inspectable from the history, with actor, note and what was open", () => {
    render(
      <ArchiveTable
        items={[
          {
            ...BASE,
            reviewStatus: "resolved",
            reviewHistory: [
              {
                periodArchivedAt: "2026-10-10T10:00:00Z",
                status: "resolved",
                openedAt: "2026-11-09T10:00:00Z",
                resolvedAt: "2026-11-12T09:00:00Z",
                resolutionKind: "office",
                resolvedByName: "Erika Office",
                note: "Dokument nicht mehr nötig",
                issues: [{ source: "document", documentType: "infection_protection_instruction", reason: "missing" }],
              },
            ],
          },
        ]}
      />,
    );
    const row = screen.getByRole("row", { name: /Anna Muster/ });
    expect(row).toHaveTextContent("Abgeschlossene Prüfungen (1)");
    expect(row).toHaveTextContent("Erika Office");
    expect(row).toHaveTextContent("Dokument nicht mehr nötig");
    expect(row).toHaveTextContent("Offen waren");
  });
});

describe("Retention table", () => {
  test("lists archive date, days archived, missing items, review status and both Office actions", () => {
    render(<RetentionTable items={[BASE]} />);
    const row = screen.getByRole("row", { name: /Anna Muster/ });
    expect(row).toHaveTextContent("41");
    expect(row).toHaveTextContent("Infektionsschutz");
    expect(row).toHaveTextContent("Informationsanfrage");
    expect(row).toHaveTextContent("Prüfung offen");
    expect(within(row).getByRole("button", { name: "Prüfung für Anna Muster abschließen" })).toBeInTheDocument();
    expect(within(row).getByRole("button", { name: "Anna Muster wiederherstellen" })).toBeInTheDocument();
    expect(within(row).getByRole("link", { name: "Anna Muster" })).toHaveAttribute("href", "/office/applicants/11111111-1111-1111-1111-111111111111?from=archive");
  });
});

describe("Löschprüfung table", () => {
  const READY: ArchivedApplicantItem = {
    ...BASE,
    handoffStatus: "ready_for_review",
    activeHolds: 0,
    openIssues: [],
    reviewStatus: "none",
    retentionStatus: "handed_off",
    retentionHandedOffAt: "2026-11-09T11:00:00Z",
  };

  test("hides the handoff column and its technical explanations while the handoff is disabled", () => {
    render(<DeletionReviewTable items={[READY]} />);
    expect(screen.queryByRole("columnheader", { name: /Handoff|Übergabe/ })).not.toBeInTheDocument();
    const row = screen.getByRole("row", { name: /Anna Muster/ });
    expect(row).not.toHaveTextContent("Bereit zur Löschprüfung");
    expect(row).not.toHaveTextContent("Noch nicht übergeben");
    expect(row).not.toHaveTextContent("Keine offenen Punkte, keine aktive Sperre");
    expect(row).toHaveTextContent("Mannheim");
    expect(row).toHaveTextContent("Keine Prüfung erforderlich");
    // header and body keep the same number of cells (alignment)
    expect(within(screen.getAllByRole("row")[0]).getAllByRole("columnheader")).toHaveLength(within(row).getAllByRole("cell").length);
  });

  test("shows name, branch, archive date, handoff status and review information once the handoff is enabled", () => {
    render(<DeletionReviewTable items={[READY]} handoffEnabled />);
    expect(screen.getByRole("columnheader", { name: "Übergabestatus" })).toBeInTheDocument();
    const row = screen.getByRole("row", { name: /Anna Muster/ });
    expect(row).toHaveTextContent("Mannheim");
    expect(row).toHaveTextContent("41 Tage im Archiv");
    expect(row).toHaveTextContent("Bereit zur Löschprüfung");
    expect(row).toHaveTextContent("Keine offenen Punkte, keine aktive Sperre");
    expect(row).toHaveTextContent("Keine Prüfung erforderlich");
    expect(within(row).getByRole("link", { name: "Anna Muster" })).toHaveAttribute("href", "/office/applicants/11111111-1111-1111-1111-111111111111?from=archive");
    expect(within(screen.getAllByRole("row")[0]).getAllByRole("columnheader")).toHaveLength(within(row).getAllByRole("cell").length);
  });

  test("closed reviews stay inspectable here", () => {
    render(
      <DeletionReviewTable
        items={[
          {
            ...READY,
            reviewHistory: [
              {
                periodArchivedAt: "2026-10-10T10:00:00Z",
                status: "resolved",
                openedAt: "2026-11-09T10:00:00Z",
                resolvedAt: "2026-11-12T09:00:00Z",
                resolutionKind: "system",
                resolvedByName: null,
                note: "Automatisch geschlossen: keine offenen Unterlagen oder Anfragen mehr",
                issues: [],
              },
            ],
          },
        ]}
      />,
    );
    const row = screen.getByRole("row", { name: /Anna Muster/ });
    expect(row).toHaveTextContent("Abgeschlossene Prüfungen (1)");
    expect(row).not.toHaveTextContent("Keine Prüfung erforderlich");
  });

  test("the only deletion control is the permanently disabled Löschen button; restore is the only working action", () => {
    render(<DeletionReviewTable items={[READY]} />);
    const del = screen.getByRole("button", { name: /Löschen/ });
    expect(del).toBeDisabled();
    expect(screen.queryByText(/endgültig gelöscht/i)).not.toBeInTheDocument();
    const row = screen.getByRole("row", { name: /Anna Muster/ });
    expect(within(row).getAllByRole("button")).toHaveLength(1);
    expect(within(row).getByRole("button", { name: "Anna Muster wiederherstellen" })).toBeInTheDocument();
  });
});
