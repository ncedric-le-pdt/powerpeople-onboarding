// @vitest-environment jsdom
import { describe, expect, test, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SortButton } from "@/components/office/sort-button";
import type { ApplicantListParams } from "@/lib/office/applicant-list-params";

const pushMock = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: pushMock }),
}));

const BASE_PARAMS: ApplicantListParams = {
  search: null,
  status: null,
  currentStatus: null,
  workflowStatus: null,
  page: 1,
  sortBy: "last_activity",
  sortDir: "desc",
};

describe("SortButton", () => {
  test("clicking an inactive column sorts it ascending and resets to page 1", async () => {
    const user = userEvent.setup();
    render(<SortButton current={{ ...BASE_PARAMS, page: 3 }} column="name" label="Bewerber:in" />);

    await user.click(screen.getByRole("button", { name: /Bewerber:in/ }));

    // dir=asc is explicit here because it differs from the default
    // (desc) — buildApplicantListHref only omits params that match the
    // canonical default.
    expect(pushMock).toHaveBeenCalledWith("/office/applicants?sort=name&dir=asc");
  });

  test("clicking the already-active ascending column toggles to descending", async () => {
    const user = userEvent.setup();
    const current: ApplicantListParams = { ...BASE_PARAMS, sortBy: "name", sortDir: "asc" };
    render(<SortButton current={current} column="name" label="Bewerber:in" />);

    await user.click(screen.getByRole("button", { name: /Bewerber:in/ }));

    // dir is omitted here because desc is the canonical default.
    expect(pushMock).toHaveBeenCalledWith("/office/applicants?sort=name");
  });

  test("clicking the already-active descending column toggles to ascending", async () => {
    const user = userEvent.setup();
    const current: ApplicantListParams = { ...BASE_PARAMS, sortBy: "created", sortDir: "desc" };
    render(<SortButton current={current} column="created" label="Erstellt" />);

    await user.click(screen.getByRole("button", { name: /Erstellt/ }));

    expect(pushMock).toHaveBeenCalledWith("/office/applicants?sort=created&dir=asc");
  });

  test("renders as a real button, not a link", () => {
    render(<SortButton current={BASE_PARAMS} column="status" label="Status" />);
    const button = screen.getByRole("button", { name: /Status/ });
    expect(button.tagName).toBe("BUTTON");
  });
});
