// @vitest-environment jsdom
import { describe, expect, test, vi } from "vitest";
import { render, screen } from "@testing-library/react";

vi.mock("server-only", () => ({}));
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/lohn",
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));
vi.mock("@/lib/lohn/session", () => ({ resolveLohnUser: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({}) }));
vi.mock("@/lib/office/document-review-service", () => ({ deliverRejectionNotification: vi.fn() }));
vi.mock("@/lib/supabase/urls", () => ({ toPublicStorageUrl: (url: string) => url }));

import { LohnReviewListView } from "@/components/lohn/lohn-review-list-page";
import { LohnReviewPagination } from "@/components/lohn/lohn-review-pagination";
import { LohnReviewRows } from "@/components/lohn/lohn-review-rows";
import { LohnSearchForm } from "@/components/lohn/lohn-search-form";
import type { LohnReviewListItem } from "@/lib/lohn/review-service";

const ITEM: LohnReviewListItem = {
  applicantId: "app-1",
  firstName: "Anna",
  lastName: "Beispiel",
  state: "exported",
  exportedAt: "2026-10-01T10:00:00Z",
  lastCompletedAt: null,
  lastDocumentExportAt: null,
  newDocumentCount: 0,
  outstandingCount: 0,
  activityAt: "2026-10-01T10:00:00Z",
  personalnummer: "100123",
};

describe("LohnSearchForm", () => {
  test("renders a GET search form without reset link when no search is active", () => {
    render(<LohnSearchForm basePath="/lohn/exported" search={null} />);
    const form = screen.getByRole("search");
    expect(form).toHaveAttribute("method", "get");
    expect(form).toHaveAttribute("action", "/lohn/exported");
    const input = screen.getByRole("searchbox", { name: "Bewerber:innen suchen" });
    expect(input).toHaveAttribute("name", "search");
    expect(input).toHaveAttribute("placeholder", "Name oder Personalnummer");
    expect(screen.getByRole("button", { name: "Suchen" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Zurücksetzen" })).toBeNull();
  });

  test("prefills the term and shows the reset link to the bare path", () => {
    render(<LohnSearchForm basePath="/lohn/recent" search="Anna" />);
    expect(screen.getByRole("searchbox")).toHaveValue("Anna");
    expect(screen.getByRole("link", { name: "Zurücksetzen" })).toHaveAttribute("href", "/lohn/recent");
  });
});

describe("LohnReviewPagination", () => {
  test("preserves the search term and omits page 1", () => {
    const { rerender } = render(
      <LohnReviewPagination basePath="/lohn/exported" page={2} totalCount={80} pageSize={25} search="Anna Beispiel" />,
    );
    expect(screen.getByRole("link", { name: "Zurück" })).toHaveAttribute("href", "/lohn/exported?search=Anna+Beispiel");
    expect(screen.getByRole("link", { name: "Weiter" })).toHaveAttribute(
      "href",
      "/lohn/exported?search=Anna+Beispiel&page=3",
    );

    rerender(<LohnReviewPagination basePath="/lohn/exported" page={2} totalCount={80} pageSize={25} />);
    expect(screen.getByRole("link", { name: "Zurück" })).toHaveAttribute("href", "/lohn/exported");
    expect(screen.getByRole("link", { name: "Weiter" })).toHaveAttribute("href", "/lohn/exported?page=3");
  });
});

describe("LohnReviewRows personalnummer", () => {
  test("shows the Personalnummer only when present", () => {
    render(<LohnReviewRows items={[ITEM, { ...ITEM, applicantId: "app-2", personalnummer: null }]} />);
    expect(screen.getAllByText(/Personalnummer:/)).toHaveLength(1);
    expect(screen.getByText("Personalnummer: 100123")).toBeInTheDocument();
  });
});

describe("LohnReviewListView", () => {
  test("shows the filtered total and the rows for an active search", () => {
    render(
      <LohnReviewListView
        state="exported"
        search="Anna"
        result={{ items: [ITEM], totalCount: 1, page: 1, pageSize: 25 }}
      />,
    );
    expect(screen.getByTestId("lohn-search-total")).toHaveTextContent("1 Treffer");
    expect(screen.getByRole("link", { name: /Anna Beispiel/ })).toBeInTheDocument();
  });

  test("shows the no-hits state with the escaped term and a reset link", () => {
    render(
      <LohnReviewListView
        state="recent"
        search={'<b>x</b>'}
        result={{ items: [], totalCount: 0, page: 1, pageSize: 25 }}
      />,
    );
    expect(screen.getByText("Keine Treffer für „<b>x</b>“.")).toBeInTheDocument();
    expect(document.querySelector("b")).toBeNull();
    expect(screen.getAllByRole("link", { name: "Zurücksetzen" }).length).toBeGreaterThan(0);
  });

  test("keeps the existing empty copy without a search", () => {
    render(
      <LohnReviewListView state="completed" search={null} result={{ items: [], totalCount: 0, page: 1, pageSize: 25 }} />,
    );
    expect(screen.getByText("Noch keine erledigten Bewerber:innen.")).toBeInTheDocument();
    expect(screen.queryByTestId("lohn-search-total")).toBeNull();
  });

  test("titles the recent list Nachreichung offen", () => {
    render(
      <LohnReviewListView state="recent" search={null} result={{ items: [], totalCount: 0, page: 1, pageSize: 25 }} />,
    );
    expect(screen.getByRole("heading", { name: "Nachreichung offen" })).toBeInTheDocument();
  });
});
