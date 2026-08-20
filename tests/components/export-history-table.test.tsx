// @vitest-environment jsdom
import { describe, expect, test } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { ExportHistoryTable } from "@/components/office/export-history-table";
import type { OfficeExportHistoryListItem } from "@/lib/office/export-history-service";

const ITEM: OfficeExportHistoryListItem = {
  exportId: "eeeeeeee-1111-1111-1111-111111111111",
  applicantId: "11111111-1111-1111-1111-111111111111",
  firstName: "Anna",
  lastName: "Muster",
  generatedAt: "2026-08-16T10:00:00Z",
  generatedFilename: "PowerPeople_Export_2026-08-16_1430.zip",
  exportVersion: 2,
  generatedByName: "Sabine Büro",
};

describe("ExportHistoryTable", () => {
  test("renders an empty table (header only) when items is empty", () => {
    render(<ExportHistoryTable items={[]} />);

    expect(screen.getByRole("table")).toBeInTheDocument();
    expect(screen.queryAllByRole("row")).toHaveLength(1); // header row only
  });

  test("renders one row with date, filename, version, and office user name", () => {
    render(<ExportHistoryTable items={[ITEM]} />);

    const row = screen.getByRole("row", { name: /Anna Muster/ });
    expect(within(row).getByText("PowerPeople_Export_2026-08-16_1430.zip")).toBeInTheDocument();
    expect(within(row).getByText("2")).toBeInTheDocument();
    expect(within(row).getByText("Sabine Büro")).toBeInTheDocument();
    expect(within(row).getByText("16.08.2026, 12:00")).toBeInTheDocument();
  });

  test("the applicant name links to that applicant's detail page", () => {
    render(<ExportHistoryTable items={[ITEM]} />);

    const link = screen.getByRole("link", { name: "Anna Muster" });
    expect(link).toHaveAttribute("href", "/office/applicants/11111111-1111-1111-1111-111111111111");
  });

  test("a null generatedByName falls back to a human-readable placeholder, never a raw id", () => {
    render(<ExportHistoryTable items={[{ ...ITEM, generatedByName: null }]} />);

    const row = screen.getByRole("row", { name: /Anna Muster/ });
    expect(within(row).getByText("Unbekannt")).toBeInTheDocument();
    expect(row.textContent).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/);
  });

  test("two rows from the same batch (shared filename) both render independently", () => {
    const second: OfficeExportHistoryListItem = {
      ...ITEM,
      exportId: "eeeeeeee-2222-2222-2222-222222222222",
      applicantId: "22222222-2222-2222-2222-222222222222",
      firstName: "Bernd",
      lastName: "Zwei",
    };
    render(<ExportHistoryTable items={[ITEM, second]} />);

    expect(screen.getAllByText("PowerPeople_Export_2026-08-16_1430.zip")).toHaveLength(2);
    expect(screen.getByRole("link", { name: "Anna Muster" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Bernd Zwei" })).toBeInTheDocument();
  });
});
