// @vitest-environment jsdom
import { describe, expect, test } from "vitest";
import { render, screen } from "@testing-library/react";
import { ExportHistoryPagination } from "@/components/office/export-history-pagination";

describe("ExportHistoryPagination", () => {
  test("shows the current page, total pages, and result count", () => {
    render(<ExportHistoryPagination page={2} totalCount={30} pageSize={25} />);

    expect(screen.getByText("Seite 2 von 2 · 30 Ergebnisse")).toBeInTheDocument();
  });

  test("singular result count wording for exactly one result", () => {
    render(<ExportHistoryPagination page={1} totalCount={1} pageSize={25} />);

    expect(screen.getByText("Seite 1 von 1 · 1 Ergebnis")).toBeInTheDocument();
  });

  test("Zurück is disabled on the first page", () => {
    render(<ExportHistoryPagination page={1} totalCount={30} pageSize={25} />);

    const back = screen.getByRole("button", { name: "Zurück" });
    expect(back).toBeDisabled();
  });

  test("Weiter is disabled on the last page", () => {
    render(<ExportHistoryPagination page={2} totalCount={30} pageSize={25} />);

    const next = screen.getByRole("button", { name: "Weiter" });
    expect(next).toBeDisabled();
  });

  test("Weiter links to the next page", () => {
    render(<ExportHistoryPagination page={1} totalCount={60} pageSize={25} />);

    const next = screen.getByRole("link", { name: "Weiter" });
    expect(next).toHaveAttribute("href", "/office/export-history?page=2");
  });

  test("Zurück from page 2 links to the bare (default) URL, not ?page=1", () => {
    render(<ExportHistoryPagination page={2} totalCount={60} pageSize={25} />);

    const back = screen.getByRole("link", { name: "Zurück" });
    expect(back).toHaveAttribute("href", "/office/export-history");
  });

  test("Zurück from page 3 links to ?page=2", () => {
    render(<ExportHistoryPagination page={3} totalCount={100} pageSize={25} />);

    const back = screen.getByRole("link", { name: "Zurück" });
    expect(back).toHaveAttribute("href", "/office/export-history?page=2");
  });

  test("an empty result set (zero total) still shows page 1 of 1, both controls disabled", () => {
    render(<ExportHistoryPagination page={1} totalCount={0} pageSize={25} />);

    expect(screen.getByText("Seite 1 von 1 · 0 Ergebnisse")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Zurück" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Weiter" })).toBeDisabled();
  });
});

describe("ExportHistoryPagination basePath", () => {
  test("links use the given basePath", () => {
    render(<ExportHistoryPagination page={2} totalCount={90} pageSize={25} basePath="/office/updates" />);
    expect(screen.getByRole("link", { name: "Zurück" })).toHaveAttribute("href", "/office/updates");
    expect(screen.getByRole("link", { name: "Weiter" })).toHaveAttribute("href", "/office/updates?page=3");
  });
});
