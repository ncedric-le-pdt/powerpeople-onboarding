// @vitest-environment jsdom
import { describe, expect, test, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import type { ReactElement } from "react";

const { summaryMock, newMock, updatesMock, branchMock, statesMock } = vi.hoisted(() => ({
  summaryMock: vi.fn(), newMock: vi.fn(), updatesMock: vi.fn(), branchMock: vi.fn(), statesMock: vi.fn(),
}));
vi.mock("@/lib/office/dashboard-service", () => ({
  getOfficeDashboardSummary: summaryMock,
  listOfficeDashboardNewApplicants: newMock,
  getOfficeDocumentUpdateQueue: updatesMock,
}));
vi.mock("@/lib/office/operational-outcome-service", () => ({
  loadOperationalStates: statesMock,
  operationalStateOrDefault: () => ({ canMarkNichtAngetreten: false, canMarkManuellErledigt: false }),
}));
vi.mock("@/lib/office/session", () => ({ resolveOfficeBranch: branchMock }));
vi.mock("@/app/office/(dashboard)/applicants/actions", () => ({ markNotAttendedAction: vi.fn(), setOperationalOutcomeAction: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }), usePathname: () => "/office" }));

import OfficeDashboardPage from "@/app/office/(dashboard)/page";

describe("Office dashboard: concluded applicants", () => {
  test("links to the explicit status filters and shows no counter for them", async () => {
    branchMock.mockResolvedValue({ valid: true, branch: "Mannheim", userId: "u", role: "office" });
    summaryMock.mockResolvedValue({ counts: { neu: 0, exportbereit: 0, exportiert: 0 }, exportReadyApplicants: [], exportedApplicants: [] });
    newMock.mockResolvedValue([]);
    updatesMock.mockResolvedValue([]);
    statesMock.mockResolvedValue(new Map());
    render((await OfficeDashboardPage()) as ReactElement);
    const nav = screen.getByTestId("dashboard-closed-links");
    expect(nav.querySelector('a[href="/office/applicants?status=nicht_angetreten"]')).not.toBeNull();
    expect(nav.querySelector('a[href="/office/applicants?status=manuell_erledigt"]')).not.toBeNull();
    expect(nav.textContent).not.toMatch(/\d/);
  });
});
