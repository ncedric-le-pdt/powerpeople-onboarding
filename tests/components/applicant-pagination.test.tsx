// @vitest-environment jsdom
import { describe, expect, test } from "vitest";
import { render, screen } from "@testing-library/react";
import { ApplicantPagination } from "@/components/office/applicant-pagination";
import type { ApplicantListParams } from "@/lib/office/applicant-list-params";

const BASE_PARAMS: ApplicantListParams = {
  search: null,
  status: null,
  currentStatus: null,
  workflowStatus: null,
  page: 1,
  sortBy: "last_activity",
  sortDir: "desc",
};

describe("ApplicantPagination", () => {
  test("shows the page indicator and total result count", () => {
    render(<ApplicantPagination current={{ ...BASE_PARAMS, page: 2 }} totalCount={73} pageSize={25} />);

    expect(screen.getByText("Seite 2 von 3 · 73 Ergebnisse")).toBeInTheDocument();
  });

  test("uses the singular form for exactly one result", () => {
    render(<ApplicantPagination current={BASE_PARAMS} totalCount={1} pageSize={25} />);

    expect(screen.getByText("Seite 1 von 1 · 1 Ergebnis")).toBeInTheDocument();
  });

  test("on the first page, Zurück is truly disabled (not a link)", () => {
    render(<ApplicantPagination current={BASE_PARAMS} totalCount={73} pageSize={25} />);

    const back = screen.getByRole("button", { name: "Zurück" });
    expect(back).toBeDisabled();
    expect(screen.queryByRole("link", { name: "Zurück" })).not.toBeInTheDocument();
  });

  test("on the first page, Weiter is an enabled link to page 2", () => {
    render(<ApplicantPagination current={BASE_PARAMS} totalCount={73} pageSize={25} />);

    const next = screen.getByRole("link", { name: "Weiter" });
    expect(next).toHaveAttribute("href", "/office/applicants?page=2");
  });

  test("on the last page, Weiter is truly disabled and Zurück is an enabled link", () => {
    render(<ApplicantPagination current={{ ...BASE_PARAMS, page: 3 }} totalCount={73} pageSize={25} />);

    expect(screen.getByRole("button", { name: "Weiter" })).toBeDisabled();
    expect(screen.getByRole("link", { name: "Zurück" })).toHaveAttribute(
      "href",
      "/office/applicants?page=2",
    );
  });

  test("both controls are disabled when there is only one page", () => {
    render(<ApplicantPagination current={BASE_PARAMS} totalCount={5} pageSize={25} />);

    expect(screen.getByRole("button", { name: "Zurück" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Weiter" })).toBeDisabled();
  });

  test("pagination links preserve the current search/filter/sort params", () => {
    render(
      <ApplicantPagination
        current={{ ...BASE_PARAMS, search: "anna", status: "submitted", sortBy: "name", sortDir: "asc" }}
        totalCount={73}
        pageSize={25}
      />,
    );

    expect(screen.getByRole("link", { name: "Weiter" })).toHaveAttribute(
      "href",
      "/office/applicants?search=anna&status=submitted&page=2&sort=name&dir=asc",
    );
  });
});
