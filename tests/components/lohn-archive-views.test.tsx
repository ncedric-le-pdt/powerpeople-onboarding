// @vitest-environment jsdom
import { describe, expect, test, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { usePathname } from "next/navigation";
import { ArchiveTable } from "@/components/office/archive-table";
import { RetentionTable } from "@/components/office/retention-table";
import { DeletionReviewTable } from "@/components/office/deletion-review-table";
import { ArchiveCountBoxes } from "@/components/office/archive-count-boxes";
import { ArchiveListView } from "@/components/office/archive-list-view";
import { LohnSidebar } from "@/components/lohn/lohn-sidebar";
import { LohnArchiveLifecycleSection } from "@/components/lohn/lohn-archive-lifecycle";
import { LohnArchivedDocumentsSection } from "@/components/lohn/lohn-archived-documents";
import type { ArchivedApplicantItem } from "@/lib/office/archive-service";

vi.mock("server-only", () => ({}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: vi.fn(),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/app/lohn/(dashboard)/archive/actions", () => ({
  restoreApplicantAction: vi.fn(),
  resolveRetentionReviewAction: vi.fn(),
}));

const ITEM: ArchivedApplicantItem = {
  applicantId: "11111111-1111-1111-1111-111111111111",
  firstName: "Anna",
  lastName: "Muster",
  email: "anna@example.invalid",
  branch: "Mannheim",
  personalnummer: "100123",
  operationalOutcome: "active",
  exported: false,
  exportedAt: null,
  archivedAt: "2026-10-10T10:00:00Z",
  lifecycleStage: "retention",
  inactivityDays: 41,
  creditedArchiveDays: 36,
  remainingArchiveDays: 0,
  archiveSource: "manual",
  retentionReviewDueAt: "2026-11-09T10:00:00Z",
  retentionStatus: "due",
  retentionHandedOffAt: null,
  archiveReason: "Kein Interesse",
  reactivationCount: 0,
  lastReactivationType: null,
  daysArchived: 41,
  handoffStatus: null,
  handoffAssessedAt: null,
  activeHolds: 0,
  openIssues: [{ source: "document", documentType: "infection_protection_instruction", state: "missing", reason: "missing", since: null }],
  reviewStatus: "open",
  reviewHistory: [
    {
      periodArchivedAt: "2026-10-10T10:00:00Z",
      status: "resolved",
      openedAt: "2026-11-09T10:00:00Z",
      resolvedAt: "2026-11-10T10:00:00Z",
      resolutionKind: "office",
      resolvedByName: null,
      note: "Dauerhaft fehlend",
      issues: [],
    },
  ],
};

const link = { base: "/lohn/archive" };

describe("shared archive tables in read-only mode (Lohn)", () => {
  test.each([
    ["Archiv", <ArchiveTable key="a" items={[ITEM]} detailLink={link} readOnly />],
    ["Aufbewahrung", <RetentionTable key="r" items={[ITEM]} detailLink={link} readOnly />],
    ["Löschprüfung", <DeletionReviewTable key="d" items={[ITEM]} detailLink={link} readOnly />],
  ])("%s links to the Lohn detail view and renders no action", (_name, table) => {
    render(table);
    const row = screen.getByRole("row", { name: /Anna Muster/ });
    expect(within(row).getByRole("link", { name: "Anna Muster" })).toHaveAttribute("href", `/lohn/archive/${ITEM.applicantId}`);
    // the only buttons are the read-only explanation triggers (tooltip), never an action
    const buttons = within(row).queryAllByRole("button");
    expect(buttons.filter((button) => !/Details zur Archivierung/.test(button.getAttribute("aria-label") ?? ""))).toEqual([]);
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByText(/Prüfung abschließen|wiederherstellen|Löschen/i)).toBeNull();
  });

  test("the defaults (archive management belongs to Lohn): Lohn link, Wiederherstellen, selection and the disabled Löschen", () => {
    const { unmount } = render(<ArchiveTable items={[ITEM]} />);
    expect(screen.getByRole("link", { name: "Anna Muster" })).toHaveAttribute("href", `/lohn/archive/${ITEM.applicantId}`);
    expect(screen.getByRole("button", { name: "Anna Muster wiederherstellen" })).toBeInTheDocument();
    unmount();
    render(<DeletionReviewTable items={[ITEM]} />);
    expect(screen.getAllByRole("checkbox").length).toBe(2);
    expect(screen.getByRole("button", { name: /Löschen/ })).toBeDisabled();
  });
});

describe("ArchiveCountBoxes / ArchiveListView paths", () => {
  const overview = { archiveTotal: 3, retentionTotal: 2, deletionReviewTotal: 1 };
  const params = { search: null, outcome: null, page: 1, view: "archive" as const };

  test("boxes keep the Lohn base path; the default is the Lohn archive too", () => {
    const { unmount } = render(<ArchiveCountBoxes overview={overview} params={params} basePath="/lohn/archive" />);
    expect(screen.getByTestId("archive-box-retention")).toHaveAttribute("href", "/lohn/archive?view=retention");
    expect(screen.getByTestId("archive-box-archive")).toHaveAttribute("href", "/lohn/archive");
    unmount();
    render(<ArchiveCountBoxes overview={overview} params={params} />);
    expect(screen.getByTestId("archive-box-deletion_review")).toHaveAttribute("href", "/lohn/archive?view=deletion_review");
  });

  test("the Lohn list view: form and pagination stay on /lohn/archive, rows are read-only, empty state matches Office", () => {
    const big = Array.from({ length: 25 }, (_, i) => ({ ...ITEM, applicantId: `00000000-0000-0000-0000-${String(i).padStart(12, "0")}`, lifecycleStage: "archive" as const }));
    const { container, unmount } = render(
      <ArchiveListView basePath="/lohn/archive" findEndpoint="/api/lohn/find" findSource="lohn-archive" detailLink={link} readOnly params={{ ...params, page: 1 }} result={{ items: big, totalCount: 60 }} overview={overview} intro="x" deletionReviewNote="n" />,
    );
    expect(container.querySelector("form")).toHaveAttribute("action", "/lohn/archive");
    expect(screen.getByRole("link", { name: "Weiter" })).toHaveAttribute("href", "/lohn/archive?page=2");
    expect(screen.queryByRole("button", { name: /wiederherstellen/i })).toBeNull();
    unmount();
    render(<ArchiveListView basePath="/lohn/archive" readOnly params={{ ...params, view: "deletion_review" }} result={{ items: [], totalCount: 0 }} overview={overview} intro="x" deletionReviewNote="Hinweis Löschprüfung" />);
    expect(screen.getByText("Nichts zur Löschprüfung bereit")).toBeInTheDocument();
    expect(screen.getByRole("note")).toHaveTextContent("Hinweis Löschprüfung");
  });
});

describe("Lohn sidebar", () => {
  test("has an Archiv item (active below /lohn/archive) with the retention badge", () => {
    vi.mocked(usePathname).mockReturnValue("/lohn/archive/abc");
    render(<LohnSidebar isOpen={false} onClose={vi.fn()} retentionReviewCount={3} />);
    const link = screen.getByRole("link", { name: "Archiv" });
    expect(link).toHaveAttribute("href", "/lohn/archive");
    expect(link).toHaveAttribute("aria-current", "page");
    expect(screen.getByTestId("archive-retention-badge")).toHaveTextContent("3");
  });
  test("no badge without outstanding reviews", () => {
    vi.mocked(usePathname).mockReturnValue("/lohn");
    render(<LohnSidebar isOpen={false} onClose={vi.fn()} retentionReviewCount={0} />);
    expect(screen.queryByTestId("archive-retention-badge")).toBeNull();
  });
});

describe("Lohn archived applicant detail pieces", () => {
  test("lifecycle section shows location, reason, open issues and review evidence without staff names", () => {
    render(<LohnArchiveLifecycleSection item={ITEM} />);
    expect(screen.getByTestId("lifecycle-location")).toHaveTextContent("Aufbewahrung");
    expect(screen.getByTestId("lohn-archive-lifecycle")).toHaveTextContent("manuell: Kein Interesse");
    expect(screen.getByTestId("lohn-archive-lifecycle")).toHaveTextContent("Infektionsschutz");
    expect(screen.getByTestId("lohn-archive-lifecycle")).toHaveTextContent("Dauerhaft fehlend");
    expect(screen.getByTestId("lohn-archive-lifecycle")).toHaveTextContent("Nicht exportiert");
  });

  test("documents section is a plain table: no link, no button", () => {
    render(
      <LohnArchivedDocumentsSection
        documents={[
          { requirementId: "r1", documentType: "infection_protection_instruction", isRequired: true, documentId: null, status: null, originalFilename: null, uploadedAt: null, rejectionReason: null, side: null },
        ]}
      />,
    );
    expect(screen.getByText("Nicht hochgeladen")).toBeInTheDocument();
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });
});
