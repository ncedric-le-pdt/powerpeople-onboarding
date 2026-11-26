// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const selectOfficeBranchAction = vi.fn();
const announceAdminBranch = vi.fn();
const reloadIntoSelectedBranch = vi.fn();

vi.mock("@/app/office/select-branch/actions", () => ({
  selectOfficeBranchAction: (...args: unknown[]) => selectOfficeBranchAction(...args),
}));
vi.mock("@/app/office/(dashboard)/actions", () => ({ officeSignOutAction: vi.fn() }));
vi.mock("@/components/office/admin-branch-channel", () => ({
  ADMIN_BRANCH_CHANNEL: "pp-office-admin-branch",
  announceAdminBranch: (...args: unknown[]) => announceAdminBranch(...args),
  reloadIntoSelectedBranch: () => reloadIntoSelectedBranch(),
}));

import { AdminBranchChooser } from "@/components/office/admin-branch-chooser";
import { AdminBranchSelector } from "@/components/office/admin-branch-selector";
import { AdminBranchSync } from "@/components/office/admin-branch-sync";
import { BRANCH_VALUES } from "@/lib/data/branches";

class FakeChannel {
  static open: FakeChannel[] = [];
  onmessage: ((event: { data: unknown }) => void) | null = null;
  closed = false;
  constructor(readonly name: string) {
    FakeChannel.open.push(this);
  }
  close() {
    this.closed = true;
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  FakeChannel.open = [];
  vi.stubGlobal("BroadcastChannel", FakeChannel);
});
afterEach(() => vi.unstubAllGlobals());

describe("AdminBranchChooser", () => {
  test("offers exactly the five branches and no all-branch view", () => {
    render(<AdminBranchChooser />);
    expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual([...BRANCH_VALUES, "Abmelden"]);
  });

  test("stores the choice, then loads the portal afresh", async () => {
    selectOfficeBranchAction.mockResolvedValue({ success: true });
    render(<AdminBranchChooser />);
    await userEvent.click(screen.getByRole("button", { name: "Berlin" }));
    expect(selectOfficeBranchAction).toHaveBeenCalledWith("Berlin");
    await waitFor(() => expect(reloadIntoSelectedBranch).toHaveBeenCalled());
    expect(announceAdminBranch).toHaveBeenCalledWith("Berlin");
  });
});

describe("AdminBranchSelector", () => {
  test("a refused switch stays on the page and says so", async () => {
    selectOfficeBranchAction.mockResolvedValue({ success: false, error: "Nicht verfügbar." });
    render(<AdminBranchSelector branch="Mannheim" />);
    await userEvent.selectOptions(screen.getByRole("combobox"), "Berlin");
    expect(await screen.findByRole("alert")).toHaveTextContent("Nicht verfügbar.");
    expect(reloadIntoSelectedBranch).not.toHaveBeenCalled();
    expect(announceAdminBranch).not.toHaveBeenCalled();
  });
});

describe("AdminBranchSync", () => {
  test("reloads only when another tab selected a different branch", () => {
    const { unmount } = render(<AdminBranchSync branch="Mannheim" />);
    const channel = FakeChannel.open[0];

    channel.onmessage?.({ data: { branch: "Mannheim" } });
    expect(reloadIntoSelectedBranch).not.toHaveBeenCalled();
    channel.onmessage?.({ data: { branch: "Berlin" } });
    expect(reloadIntoSelectedBranch).toHaveBeenCalledTimes(1);

    unmount();
    expect(channel.closed).toBe(true);
  });
});
