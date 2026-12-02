// @vitest-environment jsdom
import { beforeEach, describe, expect, test, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { LohnNachreichungView } from "@/components/lohn/lohn-nachreichung-page";
import { LohnRequirementActions } from "@/components/lohn/lohn-requirement-actions";
import { ArchiveCountBoxes } from "@/components/office/archive-count-boxes";
import { closeInformationRequestAction, resolveRequirementAction } from "@/app/lohn/(dashboard)/recent/actions";
import type { LohnOutstandingItem, LohnOutstandingList, LohnReviewList } from "@/lib/lohn/review-service";

const refreshMock = vi.fn();
vi.mock("server-only", () => ({}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: refreshMock }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/lohn/recent",
}));
vi.mock("@/lib/lohn/session", () => ({ resolveLohnUser: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({}) }));
vi.mock("@/lib/office/document-review-service", () => ({ deliverRejectionNotification: vi.fn() }));
vi.mock("@/lib/supabase/urls", () => ({ toPublicStorageUrl: (url: string) => url }));
vi.mock("@/app/lohn/(dashboard)/recent/actions", () => ({
  resolveRequirementAction: vi.fn(),
  closeInformationRequestAction: vi.fn(),
}));
const mockedResolve = vi.mocked(resolveRequirementAction);
const mockedClose = vi.mocked(closeInformationRequestAction);

beforeEach(() => {
  refreshMock.mockReset();
  mockedResolve.mockReset();
  mockedClose.mockReset();
});

const EMPTY_UPLOADED: LohnReviewList = { items: [], totalCount: 0, page: 1, pageSize: 25 };
const EMPTY_OUTSTANDING: LohnOutstandingList = { items: [], totalCount: 0, applicantCount: 0, page: 1, pageSize: 25 };

const ITEM: LohnOutstandingItem = {
  kind: "document",
  applicantId: "a1",
  firstName: "Anna",
  lastName: "Beispiel",
  personalnummer: "4711",
  requirementId: "r1",
  requestId: null,
  documentType: "infection_protection_instruction",
  reason: "rejected_by_lohn",
  since: "2026-12-01T09:30:00Z",
  notificationFailed: false,
  message: null,
};

describe("LohnNachreichungView", () => {
  test("two separate, titled tables with their own counts, and the page title Nachreichung offen", () => {
    render(
      <LohnNachreichungView
        search={null}
        uploaded={{
          items: [
            {
              applicantId: "u1",
              firstName: "Uwe",
              lastName: "Upload",
              state: "recent",
              exportedAt: null,
              lastCompletedAt: null,
              lastDocumentExportAt: null,
              newDocumentCount: 2,
              activityAt: "2026-12-02T08:00:00Z",
              personalnummer: null,
              outstandingCount: 0,
            },
          ],
          totalCount: 1,
          page: 1,
          pageSize: 25,
        }}
        outstanding={{ items: [ITEM], totalCount: 3, applicantCount: 2, page: 1, pageSize: 25 }}
      />,
    );

    expect(screen.getByRole("heading", { level: 1, name: "Nachreichung offen" })).toBeInTheDocument();
    const uploaded = screen.getByTestId("nachreichung-hochgeladen");
    const open = screen.getByTestId("nachreichung-offen");
    expect(within(uploaded).getByRole("heading", { name: "Hochgeladen" })).toBeInTheDocument();
    expect(within(open).getByRole("heading", { name: "Noch nicht hochgeladen" })).toBeInTheDocument();
    expect(screen.getByTestId("nachreichung-hochgeladen-count")).toHaveTextContent("1 Bewerber:in");
    expect(screen.getByTestId("nachreichung-offen-count")).toHaveTextContent("3 offene Punkte · 2 Bewerber:innen");
    // Hochgeladen above Noch nicht hochgeladen
    expect(uploaded.compareDocumentPosition(open) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(uploaded).getByTestId("lohn-new-documents-badge")).toHaveTextContent("2 neue Dokumente");
    expect(within(uploaded).getByRole("link", { name: "Bewerber:in öffnen" })).toHaveAttribute("href", "/lohn/applicants/u1");
  });

  test("an outstanding row names the applicant, the specific requirement, the status and the request time, and links to the applicant", () => {
    render(<LohnNachreichungView search={null} uploaded={EMPTY_UPLOADED} outstanding={{ items: [ITEM], totalCount: 1, applicantCount: 1, page: 1, pageSize: 25 }} />);
    const row = screen.getByTestId("outstanding-row");
    expect(within(row).getByRole("link", { name: "Anna Beispiel" })).toHaveAttribute("href", "/lohn/applicants/a1");
    expect(within(row).getByText("Infektionsschutzbelehrung")).toBeInTheDocument();
    expect(within(row).getByText("Von Lohn abgelehnt, Ersatz fehlt")).toBeInTheDocument();
    expect(within(row).getByText(/01\.12\.2026/)).toBeInTheDocument();
    expect(within(row).getByRole("button", { name: /Nicht erforderlich/ })).toBeInTheDocument();
    expect(within(row).getByRole("button", { name: /Erledigt/ })).toBeInTheDocument();
  });

  test("useful empty states for both tables, and a search-specific one", () => {
    const { rerender } = render(<LohnNachreichungView search={null} uploaded={EMPTY_UPLOADED} outstanding={EMPTY_OUTSTANDING} />);
    expect(screen.getByText(/Keine hochgeladenen Dokumente zur Prüfung/)).toBeInTheDocument();
    expect(screen.getByText(/Nichts offen/)).toBeInTheDocument();
    rerender(<LohnNachreichungView search="Zed" uploaded={EMPTY_UPLOADED} outstanding={EMPTY_OUTSTANDING} />);
    expect(screen.getAllByText(/Keine Treffer für „Zed“/)).toHaveLength(2);
  });

  test("an unanswered information request is shown as such with its question", () => {
    const request: LohnOutstandingItem = { ...ITEM, kind: "information_request", requirementId: null, requestId: "q1", documentType: null, reason: "awaiting_applicant", message: "Bitte Steuer-ID nennen" };
    render(<LohnNachreichungView search={null} uploaded={EMPTY_UPLOADED} outstanding={{ items: [request], totalCount: 1, applicantCount: 1, page: 1, pageSize: 25 }} />);
    const row = screen.getByTestId("outstanding-row");
    expect(within(row).getByText("Informationsanfrage")).toBeInTheDocument();
    expect(within(row).getByText("Informationsanfrage unbeantwortet")).toBeInTheDocument();
    expect(within(row).getByText(/Bitte Steuer-ID nennen/)).toBeInTheDocument();
  });

  test("tables are horizontally scrollable on narrow screens", () => {
    render(<LohnNachreichungView search={null} uploaded={EMPTY_UPLOADED} outstanding={{ items: [ITEM], totalCount: 1, applicantCount: 1, page: 1, pageSize: 25 }} />);
    expect(screen.getByRole("table", { name: "Noch nicht hochgeladen" }).parentElement?.className).toMatch(/overflow-x-auto/);
  });
});

describe("LohnRequirementActions", () => {
  test("Nicht erforderlich needs a reason, confirms with it and refreshes", async () => {
    mockedResolve.mockResolvedValue({ success: true, changed: true });
    render(<LohnRequirementActions applicantId="a1" requirementId="r1" requestId={null} requirementLabel="Anna, Infektionsschutz" />);

    await userEvent.click(screen.getByRole("button", { name: /Nicht erforderlich/ }));
    const confirm = screen.getByRole("button", { name: "Als nicht erforderlich speichern" });
    expect(confirm).toBeDisabled();
    await userEvent.type(screen.getByLabelText(/Grund/), "kurz");
    expect(confirm).toBeDisabled();
    await userEvent.type(screen.getByLabelText(/Grund/), " und klar");
    await userEvent.click(confirm);

    expect(mockedResolve).toHaveBeenCalledWith("a1", "r1", "not_required", "kurz und klar");
    expect(mockedClose).not.toHaveBeenCalled();
    expect(refreshMock).toHaveBeenCalled();
  });

  test("Erledigt for an information request uses the request action", async () => {
    mockedClose.mockResolvedValue({ success: true, changed: true });
    render(<LohnRequirementActions applicantId="a1" requirementId={null} requestId="q1" requirementLabel="Anna, Informationsanfrage" />);
    await userEvent.click(screen.getByRole("button", { name: /Erledigt/ }));
    await userEvent.type(screen.getByLabelText(/Grund/), "Telefonisch geklärt");
    await userEvent.click(screen.getByRole("button", { name: "Als erledigt speichern" }));
    expect(mockedClose).toHaveBeenCalledWith("a1", "q1", "done_externally", "Telefonisch geklärt");
    expect(mockedResolve).not.toHaveBeenCalled();
  });

  test("a failure is shown and nothing is refreshed; cancel returns to the two buttons", async () => {
    mockedResolve.mockResolvedValue({ success: false, error: "Diese Anforderung ist nicht mehr offen. Bitte laden Sie die Seite neu." });
    render(<LohnRequirementActions applicantId="a1" requirementId="r1" requirementLabel="x" requestId={null} />);
    await userEvent.click(screen.getByRole("button", { name: /Erledigt/ }));
    await userEvent.type(screen.getByLabelText(/Grund/), "Grund genug");
    await userEvent.click(screen.getByRole("button", { name: "Als erledigt speichern" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("nicht mehr offen");
    expect(refreshMock).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Abbrechen" }));
    expect(screen.getByRole("button", { name: /Nicht erforderlich/ })).toBeInTheDocument();
  });
});

describe("Lohn archive boxes: no Aufbewahrung in the normal lifecycle", () => {
  const overview = { archiveTotal: 4, retentionTotal: 2, deletionReviewTotal: 1 };
  const params = { search: null, outcome: null, page: 1, view: "archive" } as const;

  test("Lohn shows Archiv and Löschprüfung only", () => {
    render(<ArchiveCountBoxes overview={overview} params={params} basePath="/lohn/archive" hideRetention />);
    expect(screen.getByTestId("archive-box-archive")).toBeInTheDocument();
    expect(screen.getByTestId("archive-box-deletion_review")).toBeInTheDocument();
    expect(screen.queryByTestId("archive-box-retention")).toBeNull();
    expect(screen.queryByText("Aufbewahrung")).toBeNull();
  });

  test("Office keeps its three boxes", () => {
    render(<ArchiveCountBoxes overview={overview} params={params} basePath="/office/archive" />);
    expect(screen.getByTestId("archive-box-retention")).toBeInTheDocument();
  });
});
