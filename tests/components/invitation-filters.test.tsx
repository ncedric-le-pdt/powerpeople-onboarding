// @vitest-environment jsdom
import { beforeEach, describe, expect, test, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { InvitationFilters } from "@/components/office/invitation-filters";
import type { OfficeInvitationListParams } from "@/lib/office/invitation-list-params";

const pushMock = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: pushMock }),
}));

const BASE: OfficeInvitationListParams = { search: null, category: null, view: "active", page: 1 };

beforeEach(() => pushMock.mockReset());

describe("InvitationFilters — Anzeige", () => {
  test("offers Aktiv, Nicht erforderlich and Alle, with Aktiv selected by default", () => {
    render(<InvitationFilters current={BASE} />);

    const select = screen.getByLabelText("Anzeige") as HTMLSelectElement;
    expect(Array.from(select.options).map((o) => o.textContent)).toEqual(["Aktiv", "Nicht erforderlich", "Alle"]);
    expect(select.value).toBe("active");
  });

  test("reflects the current view", () => {
    render(<InvitationFilters current={{ ...BASE, view: "not_required" }} />);
    expect((screen.getByLabelText("Anzeige") as HTMLSelectElement).value).toBe("not_required");
  });

  test("changing the view navigates immediately, resets to page 1 and keeps search and status", async () => {
    const user = userEvent.setup();
    render(<InvitationFilters current={{ ...BASE, search: "eva", category: "sent", page: 3 }} />);

    await user.selectOptions(screen.getByLabelText("Anzeige"), "all");

    expect(pushMock).toHaveBeenCalledWith("/office/invitations?q=eva&category=sent&view=all");
  });

  test("choosing Aktiv drops the view param (default)", async () => {
    const user = userEvent.setup();
    render(<InvitationFilters current={{ ...BASE, view: "all" }} />);

    await user.selectOptions(screen.getByLabelText("Anzeige"), "active");

    expect(pushMock).toHaveBeenCalledWith("/office/invitations");
  });

  test("submitting a search keeps the selected view (search never bypasses it)", async () => {
    const user = userEvent.setup();
    render(<InvitationFilters current={{ ...BASE, view: "not_required" }} />);

    await user.type(screen.getByLabelText("Suche"), "100007164");
    await user.click(screen.getByRole("button", { name: "Suchen" }));

    expect(pushMock).toHaveBeenCalledWith("/office/invitations?q=100007164&view=not_required");
  });

  test("changing the status keeps the selected view", async () => {
    const user = userEvent.setup();
    render(<InvitationFilters current={{ ...BASE, view: "all" }} />);

    await user.selectOptions(screen.getByLabelText("Status"), "sent");

    expect(pushMock).toHaveBeenCalledWith("/office/invitations?category=sent&view=all");
  });
});
