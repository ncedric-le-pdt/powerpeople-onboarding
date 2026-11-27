// @vitest-environment jsdom
import { describe, expect, test, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { BRANCH_VALUES, type Branch } from "@/lib/data/branches";
import { OfficeHeader } from "@/components/office/office-header";
import { LohnHeader } from "@/components/lohn/lohn-header";

vi.mock("@/app/office/select-branch/actions", () => ({
  selectOfficeBranchAction: vi.fn(),
}));
vi.mock("@/app/office/(dashboard)/actions", () => ({
  officeSignOutAction: vi.fn(),
}));
vi.mock("@/app/lohn/(dashboard)/actions", () => ({
  lohnSignOutAction: vi.fn(),
}));

const cases = [
  [
    "Office",
    (branch: Branch) => (
      <OfficeHeader
        fullName="Test User"
        branch={branch}
        onMenuClick={vi.fn()}
      />
    ),
  ],
  [
    "Lohn",
    (branch: Branch) => (
      <LohnHeader fullName="Test User" branch={branch} onMenuClick={vi.fn()} />
    ),
  ],
] as const;

describe.each(cases)("%s header branch badge", (portal, renderHeader) => {
  test.each(BRANCH_VALUES)(
    "shows %s for a user assigned to it, and nothing else",
    (branch) => {
      render(renderHeader(branch));
      expect(screen.getByTestId("branch-badge")).toHaveTextContent(branch);
      for (const other of BRANCH_VALUES.filter((b) => b !== branch)) {
        expect(screen.queryByText(other)).not.toBeInTheDocument();
      }
    },
  );

  test("shows Berlin for a Berlin user and never Bremen", () => {
    render(renderHeader("Berlin"));
    expect(screen.getByTestId("branch-badge")).toHaveTextContent("Berlin");
    expect(screen.queryByText("Bremen")).not.toBeInTheDocument();
  });

  test("a non-Mannheim user does not see Mannheim (not hard-coded)", () => {
    render(renderHeader("Hannover"));
    expect(screen.queryByText("Mannheim")).not.toBeInTheDocument();
    expect(screen.getByText(`PowerPeople ${portal}`)).toBeInTheDocument();
  });

  test("the badge is inert: not a button, link or form control", () => {
    render(renderHeader("Frankfurt"));
    const badge = screen.getByTestId("branch-badge");
    expect(badge.tagName).toBe("SPAN");
    expect(badge.closest("a, button, select, input")).toBeNull();
    // The only interactive controls are the menu button and sign-out.
    expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual([
      "",
      "Abmelden",
    ]);
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
  });
});
