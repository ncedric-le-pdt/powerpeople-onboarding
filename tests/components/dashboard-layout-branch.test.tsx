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
vi.mock("@/app/office/select-branch/actions", () => ({
  selectOfficeBranchAction: vi.fn(),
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
  role: "office",
  branch,
});

beforeEach(() => {
  vi.clearAllMocks();
  getArchiveOverview.mockResolvedValue({ archiveTotal: 10, retentionTotal: 0 });
  getLohnArchiveOverview.mockResolvedValue({ archiveTotal: 0, retentionTotal: 0, deletionReviewTotal: 0 });
});

describe("Office layout", () => {
  test.each(["Mannheim", "Hannover", "Frankfurt", "Hamburg"])(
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

  test("an Administrator without a selected branch is sent to the chooser and sees no content", async () => {
    verifyOfficeSession.mockResolvedValue({ valid: false, reason: "branch_required" });
    await expect(
      OfficeDashboardLayout({ children: <p>content</p> }),
    ).rejects.toThrow("REDIRECT:/office/select-branch");
  });

  test("an Administrator gets the branch selector instead of the badge, set to the selected branch", async () => {
    verifyOfficeSession.mockResolvedValue({ ...session("Berlin"), role: "admin" });
    render(await OfficeDashboardLayout({ children: <p>content</p> }));
    expect(screen.queryByTestId("branch-badge")).not.toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Standort wählen" })).toHaveValue("Berlin");
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual([
      "Mannheim",
      "Hannover",
      "Stuttgart",
      "Frankfurt",
      "Berlin",
      "Hamburg",
    ]);
  });

  test("Archiv belongs to Lohn: the Office layout neither loads archive data nor renders an Archiv badge or entry", async () => {
    verifyOfficeSession.mockResolvedValue(session("Hannover"));
    render(await OfficeDashboardLayout({ children: <p>content</p> }));
    expect(getArchiveOverview).not.toHaveBeenCalled();
    expect(screen.queryByTestId("archive-retention-badge")).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Archiv" })).not.toBeInTheDocument();
  });
});

describe("Lohn layout", () => {
  test.each(["Mannheim", "Hannover", "Stuttgart", "Hamburg"])(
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
