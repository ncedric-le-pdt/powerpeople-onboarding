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
  test("shows all six sections with Lohn links and the session user's id as the only scope", async () => {
    listMock.mockResolvedValue({ items: [], totalCount: 0, page: 1, pageSize: 25 });
    await renderPage();

    expect(countsMock).toHaveBeenCalledWith("lohn-user-1");
    expect(listMock).toHaveBeenCalledWith("lohn-user-1", "exportiert", 1);
    for (const label of ["Exportiert", "Geschickt", "Noch offen", "Abgegeben"]) {
      expect(screen.getByRole("link", { name: new RegExp(`^\\d+\\s*${label}$`) })).toBeInTheDocument();
    }
    const nav = screen.getByRole("navigation", { name: "Überwachung" });
    for (const label of ["Einladungen", "Wartet auf Mitarbeiter", "OSH-Fehler"]) {
      expect(within(nav).getByRole("link", { name: new RegExp(label) })).toBeInTheDocument();
    }
    expect(screen.getByRole("link", { name: /Geschickt/ })).toHaveAttribute("href", "/lohn/belehrungen?view=geschickt");
    expect(within(nav).getByRole("link", { name: /OSH-Fehler/ })).toHaveAttribute("href", "/lohn/belehrungen?view=osh_fehler");
  });

  test("employee lists carry no actions: no checkboxes, no send button, no links to Office", async () => {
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
  });

  test.each([
    ["einladungen", () => invitationsMock],
    ["wartet_auf_mitarbeiter", () => waitingMock],
    ["osh_fehler", () => oshMock],
  ])("%s: names are plain text, there are no buttons, and pagination stays under /lohn", async (view, mock) => {
    const row =
      view === "einladungen"
        ? { invitationId: "i1", applicantId: APPLICANT_ID, firstName: "Erika", lastName: "Muster", personalnummer: "1", origin: "manual", invitationState: "sent", attemptedAt: "2026-11-20T10:00:00Z", sentAt: "2026-11-20T10:00:00Z", revokedAt: null, cycleNumber: 1, sendKind: "initial", sendStatus: "sent", sendResolved: false, errorCode: null }
        : view === "wartet_auf_mitarbeiter"
          ? { applicantId: APPLICANT_ID, firstName: "Erika", lastName: "Muster", personalnummer: "1", completedAt: "2026-11-19T09:00:00Z", reason: "candidate_not_converted", trainings: [{ training: "sicherheit", status: "pending", validFrom: "2026-11-18", validTo: "2027-11-18" }] }
          : { exportId: "e1", applicantId: APPLICANT_ID, firstName: "Erika", lastName: "Muster", personalnummer: "1", training: "sicherheit", status: "failed", reason: "export_failed", errorCode: null, attempts: 1, identityMismatch: false, blockReason: null, completedAt: null, validFrom: "2026-11-18", validTo: "2027-11-18" };
    mock().mockResolvedValue({ status: "ok", result: { items: [row], totalCount: 40, page: 1, pageSize: 25 } });
    await renderPage({ view });

    expect(screen.getByText("Erika Muster")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Erika Muster" })).not.toBeInTheDocument();
    expect(actionButtons()).toHaveLength(0);
    expect(screen.getByRole("link", { name: "Weiter" })).toHaveAttribute("href", `/lohn/belehrungen?view=${view}&page=2`);
  });

  test("a failed monitoring loader is an explicit error state in place", async () => {
    oshMock.mockResolvedValue({ status: "error" });
    await renderPage({ view: "osh_fehler" });
    expect(within(screen.getByTestId("monitor-error")).getByRole("alert")).toHaveTextContent("OSH-Fehler konnte nicht geladen werden");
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
});
