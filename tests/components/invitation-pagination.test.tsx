// @vitest-environment jsdom
import { describe, expect, test } from "vitest";
import { render, screen } from "@testing-library/react";
import { InvitationPagination } from "@/components/office/invitation-pagination";

describe("InvitationPagination", () => {
  test("shows the filtered total and carries search, status and view into the page links", () => {
    render(
      <InvitationPagination
        current={{ search: "eva", category: "sent", view: "not_required", page: 2 }}
        totalCount={60}
        pageSize={25}
      />,
    );

    expect(screen.getByText("Seite 2 von 3 · 60 Ergebnisse")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Zurück" })).toHaveAttribute(
      "href",
      "/office/invitations?q=eva&category=sent&view=not_required",
    );
    expect(screen.getByRole("link", { name: "Weiter" })).toHaveAttribute(
      "href",
      "/office/invitations?q=eva&category=sent&view=not_required&page=3",
    );
  });

  test("the default view stays out of the URL", () => {
    render(<InvitationPagination current={{ search: null, category: null, view: "active", page: 1 }} totalCount={30} pageSize={25} />);
    expect(screen.getByRole("link", { name: "Weiter" })).toHaveAttribute("href", "/office/invitations?page=2");
  });
});
