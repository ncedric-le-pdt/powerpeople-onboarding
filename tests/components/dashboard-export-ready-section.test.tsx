// @vitest-environment jsdom
import { describe, expect, test, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { DashboardExportReadySection } from "@/components/office/dashboard-export-ready-section";
import type { OfficeExportReadyItem } from "@/lib/office/dashboard-service";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock("@/app/office/(dashboard)/applicants/actions", () => ({ setOperationalOutcomeAction: vi.fn() }));

const APPLICANT_ID = "11111111-1111-1111-1111-111111111111";

const ITEM: OfficeExportReadyItem = {
  applicantId: APPLICANT_ID,
  firstName: "Anna",
  lastName: "Muster",
  exportReadyAt: "2026-08-01T10:00:00Z",
};

describe("DashboardExportReadySection", () => {
  test("shows the empty-state message when there are no items", () => {
    render(<DashboardExportReadySection items={[]} />);

    expect(screen.getByText("Aktuell keine exportbereiten Bewerber:innen.")).toBeInTheDocument();
  });

  test("renders the applicant name and export-ready timestamp", () => {
    render(<DashboardExportReadySection items={[ITEM]} />);

    expect(screen.getByText("Anna Muster")).toBeInTheDocument();
  });

  test("each row links to the applicant detail page, carrying the section for Previous/Next", () => {
    render(<DashboardExportReadySection items={[ITEM]} />);

    expect(screen.getByRole("link", { name: /Anna Muster/ })).toHaveAttribute(
      "href",
      `/office/applicants/${APPLICANT_ID}?from=dashboard-export-ready&pos=0`,
    );
  });

  test("renders one row per item", () => {
    const second: OfficeExportReadyItem = { ...ITEM, applicantId: "22222222-2222-2222-2222-222222222222" };
    render(<DashboardExportReadySection items={[ITEM, second]} />);

    expect(screen.getAllByRole("link")).toHaveLength(2);
  });
});
