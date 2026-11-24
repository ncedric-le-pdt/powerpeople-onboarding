// @vitest-environment jsdom
import { beforeEach, describe, expect, test, vi } from "vitest";
import { render, screen } from "@testing-library/react";

const verifyOfficeSession = vi.fn();
const verifyLohnSession = vi.fn();
const getArchiveOverview = vi.fn();
const redirect = vi.fn((url: string) => {
  throw new Error(`REDIRECT:${url}`);
});

vi.mock("@/lib/office/session", () => ({
  verifyOfficeSession: () => verifyOfficeSession(),
}));
vi.mock("@/lib/office/archive-service", () => ({
  getArchiveOverview: (...args: unknown[]) => getArchiveOverview(...args),
}));
const getLohnArchiveOverview = vi.fn();
vi.mock("@/lib/lohn/archive-service", () => ({
  getLohnArchiveOverview: (...args: unknown[]) => getLohnArchiveOverview(...args),
}));
vi.mock("@/lib/lohn/session", () => ({
  verifyLohnSession: () => verifyLohnSession(),
}));
vi.mock("next/navigation", () => ({
  redirect: (u: string) => redirect(u),
  usePathname: () => "/",
}));
vi.mock("@/app/office/(dashboard)/actions", () => ({
  officeSignOutAction: vi.fn(),
}));
vi.mock("@/app/lohn/(dashboard)/actions", () => ({
  lohnSignOutAction: vi.fn(),
}));

import OfficeDashboardLayout from "@/app/office/(dashboard)/layout";
import LohnDashboardLayout from "@/app/lohn/(dashboard)/layout";

const session = (branch: string) => ({
  valid: true,
  userId: "u1",
  email: "u@example.test",
  fullName: "Test User",
  branch,
});

beforeEach(() => {
  vi.clearAllMocks();
  getArchiveOverview.mockResolvedValue({ archiveTotal: 10, retentionTotal: 0 });
  getLohnArchiveOverview.mockResolvedValue({ archiveTotal: 0, retentionTotal: 0, deletionReviewTotal: 0 });
});

describe("Office layout", () => {
  test.each(["Mannheim", "Hannover", "Frankfurt"])(
    "renders the branch from the verified session: %s",
    async (branch) => {
      verifyOfficeSession.mockResolvedValue(session(branch));
      render(await OfficeDashboardLayout({ children: <p>content</p> }));
      expect(screen.getByTestId("branch-badge")).toHaveTextContent(branch);
      expect(screen.getByText("content")).toBeInTheDocument();
    },
  );

  test("still redirects (authorization unchanged) when the session is invalid; no badge rendered", async () => {
    verifyOfficeSession.mockResolvedValue({ valid: false });
    await expect(
      OfficeDashboardLayout({ children: <p>content</p> }),
    ).rejects.toThrow("REDIRECT:/office/login");
    expect(getArchiveOverview).not.toHaveBeenCalled();
  });

  test("shows the outstanding retention reviews of the session's branch as a badge on Archiv", async () => {
    verifyOfficeSession.mockResolvedValue(session("Hannover"));
    getArchiveOverview.mockResolvedValue({ archiveTotal: 12, retentionTotal: 3 });
    render(await OfficeDashboardLayout({ children: <p>content</p> }));
    expect(getArchiveOverview).toHaveBeenCalledTimes(1);
    expect(getArchiveOverview).toHaveBeenCalledWith("Hannover");
    expect(screen.getByTestId("archive-retention-badge")).toHaveTextContent("3");
  });

  test("no badge when nothing is outstanding", async () => {
    verifyOfficeSession.mockResolvedValue(session("Mannheim"));
    render(await OfficeDashboardLayout({ children: <p>content</p> }));
    expect(screen.queryByTestId("archive-retention-badge")).not.toBeInTheDocument();
  });

  test("a failing badge lookup never takes the Office area down", async () => {
    verifyOfficeSession.mockResolvedValue(session("Mannheim"));
    getArchiveOverview.mockRejectedValue(new Error("rpc down"));
    render(await OfficeDashboardLayout({ children: <p>content</p> }));
    expect(screen.getByText("content")).toBeInTheDocument();
    expect(screen.queryByTestId("archive-retention-badge")).not.toBeInTheDocument();
  });
});

describe("Lohn layout", () => {
  test.each(["Mannheim", "Hannover", "Stuttgart"])(
    "renders the branch from the verified session: %s",
    async (branch) => {
      verifyLohnSession.mockResolvedValue(session(branch));
      render(await LohnDashboardLayout({ children: <p>content</p> }));
      expect(screen.getByTestId("branch-badge")).toHaveTextContent(branch);
    },
  );

  test("still redirects (authorization unchanged) when the session is invalid", async () => {
    verifyLohnSession.mockResolvedValue({ valid: false });
    await expect(
      LohnDashboardLayout({ children: <p>content</p> }),
    ).rejects.toThrow("REDIRECT:/lohn/login");
  });

  test("an invalid session never reaches the archive lookup", async () => {
    verifyLohnSession.mockResolvedValue({ valid: false });
    await expect(LohnDashboardLayout({ children: <p>content</p> })).rejects.toThrow("REDIRECT:/lohn/login");
    expect(getLohnArchiveOverview).not.toHaveBeenCalled();
  });

  test("shows the retention badge from the verified Lohn user's own overview", async () => {
    verifyLohnSession.mockResolvedValue(session("Hannover"));
    getLohnArchiveOverview.mockResolvedValue({ archiveTotal: 5, retentionTotal: 2, deletionReviewTotal: 1 });
    render(await LohnDashboardLayout({ children: <p>content</p> }));
    expect(getLohnArchiveOverview).toHaveBeenCalledWith("u1");
    expect(screen.getByTestId("archive-retention-badge")).toHaveTextContent("2");
  });

  test("a failing badge lookup never takes the Lohn area down", async () => {
    verifyLohnSession.mockResolvedValue(session("Mannheim"));
    getLohnArchiveOverview.mockRejectedValue(new Error("rpc down"));
    render(await LohnDashboardLayout({ children: <p>content</p> }));
    expect(screen.getByText("content")).toBeInTheDocument();
    expect(screen.queryByTestId("archive-retention-badge")).not.toBeInTheDocument();
  });
});
