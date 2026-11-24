// @vitest-environment jsdom
import { beforeEach, describe, expect, test, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import type { ReactElement } from "react";

const { listMock, resolveMock } = vi.hoisted(() => ({ listMock: vi.fn(), resolveMock: vi.fn() }));
vi.mock("@/lib/office/invitations-service", () => ({ listOfficeInvitations: listMock }));
vi.mock("@/lib/office/session", () => ({ resolveOfficeBranch: resolveMock }));
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/office/invitations",
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));
vi.mock("@/components/office/invitation-table", () => ({
  InvitationTable: ({ items }: { items: unknown[] }) => <div data-testid="table">{items.length} Zeilen</div>,
}));

import OfficeInvitationsPage from "@/app/office/(dashboard)/invitations/page";

async function renderPage(searchParams: Record<string, string> = {}) {
  const element = (await OfficeInvitationsPage({ searchParams: Promise.resolve(searchParams) })) as ReactElement | null;
  if (element) render(element);
  return element;
}

beforeEach(() => {
  listMock.mockReset();
  resolveMock.mockReset();
  resolveMock.mockResolvedValue({ valid: true, branch: "Mannheim" });
});

describe("Office Einladungen page", () => {
  test("opens on the Aktiv view and asks the service for it, scoped to the session branch", async () => {
    listMock.mockResolvedValue({ items: [{}], totalCount: 1, page: 1, pageSize: 25 });
    await renderPage();

    expect(listMock).toHaveBeenCalledWith("Mannheim", { search: null, category: null, view: "active", page: 1 });
    expect((screen.getByLabelText("Anzeige") as HTMLSelectElement).value).toBe("active");
  });

  test("passes view, search and page through together (filtering is the service's job, before pagination)", async () => {
    listMock.mockResolvedValue({ items: [{}], totalCount: 40, page: 2, pageSize: 25 });
    await renderPage({ view: "not_required", q: "Eva", page: "2" });

    expect(listMock).toHaveBeenCalledWith("Mannheim", { search: "Eva", category: null, view: "not_required", page: 2 });
    expect(screen.getByText("Seite 2 von 2 · 40 Ergebnisse")).toBeInTheDocument();
  });

  test("shows the filtered count and pagination of the selected view", async () => {
    listMock.mockResolvedValue({ items: [{}, {}], totalCount: 2, page: 1, pageSize: 25 });
    await renderPage({ view: "all" });

    expect(screen.getByText("Seite 1 von 1 · 2 Ergebnisse")).toBeInTheDocument();
    expect(screen.getByTestId("table")).toHaveTextContent("2 Zeilen");
  });

  test("empty default list keeps the original empty state", async () => {
    listMock.mockResolvedValue({ items: [], totalCount: 0, page: 1, pageSize: 25 });
    await renderPage();
    expect(screen.getByRole("heading", { name: "Noch keine Kandidat:innen aus zvoove" })).toBeInTheDocument();
  });

  test.each(["not_required", "all"])("empty %s view shows the no-results state", async (view) => {
    listMock.mockResolvedValue({ items: [], totalCount: 0, page: 1, pageSize: 25 });
    await renderPage({ view });
    expect(screen.getByRole("heading", { name: "Keine Treffer" })).toBeInTheDocument();
  });

  test("an invalid Office session renders nothing and never queries", async () => {
    resolveMock.mockResolvedValue({ valid: false });
    const element = await renderPage();

    expect(element).toBeNull();
    expect(listMock).not.toHaveBeenCalled();
  });
});
