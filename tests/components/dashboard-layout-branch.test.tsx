// @vitest-environment jsdom
import { beforeEach, describe, expect, test, vi } from "vitest";
import { render, screen } from "@testing-library/react";

const verifyOfficeSession = vi.fn();
const verifyLohnSession = vi.fn();
const redirect = vi.fn((url: string) => {
  throw new Error(`REDIRECT:${url}`);
});

vi.mock("@/lib/office/session", () => ({
  verifyOfficeSession: () => verifyOfficeSession(),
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
});
