// @vitest-environment jsdom
import { beforeEach, describe, expect, test, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import type { ReactElement } from "react";

const { countsMock, listMock, invitationsMock, waitingMock, oshMock, userMock } = vi.hoisted(() => ({
  countsMock: vi.fn(),
  listMock: vi.fn(),
  invitationsMock: vi.fn(),
  waitingMock: vi.fn(),
  oshMock: vi.fn(),
  userMock: vi.fn(),
}));

vi.mock("@/lib/lohn/belehrungen-service", () => ({
  getLohnBelehrungenCounts: countsMock,
  listLohnBelehrungen: listMock,
  listLohnBelehrungInvitations: invitationsMock,
  listLohnBelehrungWaiting: waitingMock,
  listLohnBelehrungOshProblems: oshMock,
}));
vi.mock("@/app/office/(dashboard)/belehrungen/actions", () => ({ resolveBelehrungTransferErrorAction: vi.fn() }));
vi.mock("@/lib/lohn/session", () => ({ resolveLohnUser: userMock }));

import LohnBelehrungenPage from "@/app/lohn/(dashboard)/belehrungen/page";
import { LohnSidebar } from "@/components/lohn/lohn-sidebar";

vi.mock("next/navigation", () => ({ usePathname: () => "/lohn/belehrungen" }));

const APPLICANT_ID = "11111111-1111-1111-1111-111111111111";
const COUNTS = {
  counts: { exportiert: 2, geschickt: 1, noch_offen: 0, abgegeben: 5 },
  monitor: { einladungen: 4, wartet_auf_mitarbeiter: 1, osh_fehler: 3 },
};

/** Enabled buttons only: the disabled pagination placeholders are not actions. */
const actionButtons = () => screen.queryAllByRole("button").filter((b) => !(b as HTMLButtonElement).disabled);

async function renderPage(searchParams: Record<string, string> = {}) {
  const element = (await LohnBelehrungenPage({ searchParams: Promise.resolve(searchParams) })) as ReactElement | null;
  if (element) render(element);
  return element;
}

beforeEach(() => {
  [countsMock, listMock, invitationsMock, waitingMock, oshMock, userMock].forEach((m) => m.mockReset());
  userMock.mockResolvedValue({ valid: true, userId: "lohn-user-1" });
  countsMock.mockResolvedValue(COUNTS);
});

describe("Lohn Belehrungen page (read-only)", () => {
  test("shows exactly three status cards (Geschickt, Offen, Abgegeben), no Exportiert card, and the session user's id as the only scope", async () => {
    listMock.mockResolvedValue({ items: [], totalCount: 0, page: 1, pageSize: 25 });
    await renderPage();

    expect(countsMock).toHaveBeenCalledWith("lohn-user-1");
    // The default view is Geschickt; the exported directory is never requested from Lohn.
    expect(listMock).toHaveBeenCalledWith("lohn-user-1", "geschickt", 1);
    expect(listMock).not.toHaveBeenCalledWith("lohn-user-1", "exportiert", expect.anything());
    for (const label of ["Geschickt", "Offen", "Abgegeben"]) {
      expect(screen.getByRole("link", { name: new RegExp(`^\\d+\\s*${label}$`) })).toBeInTheDocument();
    }
    expect(screen.queryByRole("link", { name: /Exportiert/ })).not.toBeInTheDocument();
    expect(screen.queryByText("Noch offen")).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: /^\d+\s*Offen$/ })).toHaveAttribute("href", "/lohn/belehrungen?view=noch_offen");
    expect(screen.getByRole("link", { name: /^\d+\s*Geschickt$/ })).toHaveAttribute("href", "/lohn/belehrungen?view=geschickt");
    expect(screen.getByRole("link", { name: /^\d+\s*Geschickt$/ })).toHaveAttribute("aria-current", "page");

    const nav = screen.getByRole("navigation", { name: "Überwachung" });
    for (const label of ["Einladungen", "Wartet auf Mitarbeiter Status", "Übertragungsfehler"]) {
      expect(within(nav).getByRole("link", { name: new RegExp(label) })).toBeInTheDocument();
    }
    expect(screen.queryByText(/OSH-Fehler/)).not.toBeInTheDocument();
    expect(within(nav).getByRole("link", { name: /Übertragungsfehler/ })).toHaveAttribute("href", "/lohn/belehrungen?view=osh_fehler");
  });

  test("?view=exportiert on Lohn falls back to Geschickt and never lists exported employees", async () => {
    listMock.mockResolvedValue({ items: [], totalCount: 0, page: 1, pageSize: 25 });
    await renderPage({ view: "exportiert" });
    expect(listMock).toHaveBeenCalledWith("lohn-user-1", "geschickt", 1);
    expect(listMock).toHaveBeenCalledTimes(1);
  });

  test("employee lists carry no actions: no checkboxes, no send button; names link to the Lohn Belehrungen detail page only", async () => {
    listMock.mockResolvedValue({
      items: [
        {
          applicantId: APPLICANT_ID, firstName: "Erika", lastName: "Muster", personalnummer: "100234",
          exportedAt: "2026-11-01T10:00:00Z", cycleStatus: null, invitedAt: null, folgebelehrungCompletedAt: null,
          sicherheitsbelehrungCompletedAt: null, submittedAt: null, nextRenewalDueOn: null, isHistorical: false,
        },
      ],
      totalCount: 1, page: 1, pageSize: 25,
    });
    await renderPage();

    expect(screen.getByText("Erika Muster")).toBeInTheDocument();
    expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
    expect(screen.queryByRole("button", { name: /Belehrung senden/ })).not.toBeInTheDocument();
    expect(actionButtons()).toHaveLength(0);
    const hrefs = screen.getAllByRole("link").map((a) => a.getAttribute("href"));
    expect(hrefs.some((h) => h?.startsWith("/office"))).toBe(false);
    expect(screen.getByRole("link", { name: "Erika Muster" })).toHaveAttribute("href", `/lohn/belehrungen/${APPLICANT_ID}`);
  });

  test.each([
    ["einladungen", () => invitationsMock],
    ["wartet_auf_mitarbeiter", () => waitingMock],
    ["osh_fehler", () => oshMock],
  ])("%s: names link to the Lohn Belehrungen detail page, there are no buttons, and pagination stays under /lohn", async (view, mock) => {
    const row =
      view === "einladungen"
        ? { invitationId: "i1", applicantId: APPLICANT_ID, firstName: "Erika", lastName: "Muster", personalnummer: "1", origin: "manual", invitationState: "sent", attemptedAt: "2026-11-20T10:00:00Z", sentAt: "2026-11-20T10:00:00Z", revokedAt: null, cycleNumber: 1, sendKind: "initial", sendStatus: "sent", sendResolved: false, errorCode: null }
        : view === "wartet_auf_mitarbeiter"
          ? { applicantId: APPLICANT_ID, firstName: "Erika", lastName: "Muster", personalnummer: "1", completedAt: "2026-11-19T09:00:00Z", reason: "candidate_not_converted", trainings: [{ training: "sicherheit", status: "pending", validFrom: "2026-11-18", validTo: "2027-11-18" }] }
          : { exportId: "e1", applicantId: APPLICANT_ID, firstName: "Erika", lastName: "Muster", personalnummer: "1", training: "sicherheit", status: "failed", reason: "export_failed", errorCode: null, attempts: 1, identityMismatch: false, blockReason: null, completedAt: null, validFrom: "2026-11-18", validTo: "2027-11-18" };
    mock().mockResolvedValue({ status: "ok", result: { items: [row], totalCount: 40, page: 1, pageSize: 25 } });
    await renderPage({ view });

    expect(screen.getByText("Erika Muster")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Erika Muster" })).toHaveAttribute("href", `/lohn/belehrungen/${APPLICANT_ID}`);
    expect(actionButtons()).toHaveLength(0);
    expect(screen.getByRole("link", { name: "Weiter" })).toHaveAttribute("href", `/lohn/belehrungen?view=${view}&page=2`);
  });

  test("a failed monitoring loader is an explicit error state in place", async () => {
    oshMock.mockResolvedValue({ status: "error" });
    await renderPage({ view: "osh_fehler" });
    expect(within(screen.getByTestId("monitor-error")).getByRole("alert")).toHaveTextContent("Übertragungsfehler konnte nicht geladen werden");
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  test("a failed summary propagates to the Lohn error boundary instead of showing zeros", async () => {
    countsMock.mockRejectedValue(new Error("Failed to load lohn Belehrungen summary"));
    await expect(renderPage()).rejects.toThrow("Failed to load lohn Belehrungen summary");
  });

  test("renders nothing without a Lohn user (the layout is the gate)", async () => {
    userMock.mockResolvedValue({ valid: false });
    expect(await renderPage()).toBeNull();
    expect(countsMock).not.toHaveBeenCalled();
  });
});

describe("Lohn sidebar", () => {
  test("has a Belehrungen entry that is active under /lohn/belehrungen while Dashboard is not", () => {
    render(<LohnSidebar isOpen onClose={() => {}} />);
    expect(screen.getByRole("link", { name: "Belehrungen" })).toHaveAttribute("href", "/lohn/belehrungen");
    expect(screen.getByRole("link", { name: "Belehrungen" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("link", { name: "Dashboard" })).not.toHaveAttribute("aria-current");
  });

  test("Belehrungen sits in its own BELEHRUNGEN section like Office; all other entries stay in the main navigation", () => {
    render(<LohnSidebar isOpen onClose={() => {}} />);
    const group = screen.getByTestId("sidebar-belehrungen-group");
    expect(within(group).getByText("BELEHRUNGEN")).toBeInTheDocument();
    expect(within(group).getAllByRole("link").map((a) => a.textContent)).toEqual(["Belehrungen"]);
    expect(group.className).toContain("mt-[189px]");
    const main = screen.getAllByRole("navigation").find((n) => n !== group) as HTMLElement;
    expect(within(main).getAllByRole("link").map((a) => a.textContent)).toEqual(["Dashboard", "Exportiert", "Nachreichung offen", "Erledigt", "Archiv"]);
  });
});
