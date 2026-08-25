// @vitest-environment jsdom
import { describe, expect, test } from "vitest";
import { render, screen } from "@testing-library/react";
import { DocumentReminderHistoryPagination } from "@/components/office/document-reminder-history-pagination";

describe("DocumentReminderHistoryPagination", () => {
  test("shows the current page, total pages, and result count", () => {
    render(<DocumentReminderHistoryPagination page={2} totalCount={30} pageSize={25} />);

    expect(screen.getByText("Seite 2 von 2 · 30 Ergebnisse")).toBeInTheDocument();
  });

  test("singular result count wording for exactly one result", () => {
    render(<DocumentReminderHistoryPagination page={1} totalCount={1} pageSize={25} />);

    expect(screen.getByText("Seite 1 von 1 · 1 Ergebnis")).toBeInTheDocument();
  });

  test("Zurück is disabled on the first page", () => {
    render(<DocumentReminderHistoryPagination page={1} totalCount={30} pageSize={25} />);

    expect(screen.getByRole("button", { name: "Zurück" })).toBeDisabled();
  });

  test("Weiter is disabled on the last page", () => {
    render(<DocumentReminderHistoryPagination page={2} totalCount={30} pageSize={25} />);

    expect(screen.getByRole("button", { name: "Weiter" })).toBeDisabled();
  });

  test("Weiter links to the next page", () => {
    render(<DocumentReminderHistoryPagination page={1} totalCount={60} pageSize={25} />);

    const next = screen.getByRole("link", { name: "Weiter" });
    expect(next).toHaveAttribute("href", "/office/communication-history?page=2");
  });

  test("Zurück from page 2 links to the bare (default) URL, not ?page=1", () => {
    render(<DocumentReminderHistoryPagination page={2} totalCount={60} pageSize={25} />);

    const back = screen.getByRole("link", { name: "Zurück" });
    expect(back).toHaveAttribute("href", "/office/communication-history");
  });

  test("Zurück from page 3 links to ?page=2", () => {
    render(<DocumentReminderHistoryPagination page={3} totalCount={100} pageSize={25} />);

    const back = screen.getByRole("link", { name: "Zurück" });
    expect(back).toHaveAttribute("href", "/office/communication-history?page=2");
  });

  test("an empty result set (zero total) still shows page 1 of 1, both controls disabled", () => {
    render(<DocumentReminderHistoryPagination page={1} totalCount={0} pageSize={25} />);

    expect(screen.getByText("Seite 1 von 1 · 0 Ergebnisse")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Zurück" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Weiter" })).toBeDisabled();
  });
});
