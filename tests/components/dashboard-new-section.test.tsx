// @vitest-environment jsdom
import { describe, expect, test, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { DashboardNewSection } from "@/components/office/dashboard-new-section";
import type { OfficeApplicantListItem } from "@/lib/office/applicants-list-service";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock("@/app/office/(dashboard)/applicants/actions", () => ({ setOperationalOutcomeAction: vi.fn() }));

const APPLICANT_ID = "11111111-1111-1111-1111-111111111111";

const ITEM: OfficeApplicantListItem = {
  applicantId: APPLICANT_ID,
  firstName: "Anna",
  lastName: "Muster",
  email: "anna@example.invalid",
  status: "submitted",
  currentStep: 7,
  currentStatus: null,
  lastActivityAt: "2026-08-01T10:00:00Z",
  createdAt: "2026-07-30T10:00:00Z",
  workflowStatus: "new",
};

describe("DashboardNewSection", () => {
  test("is titled Neu eingereicht and shows the empty-state message when there are no items", () => {
    render(<DashboardNewSection items={[]} />);

    expect(screen.getByRole("heading", { name: "Neu eingereicht" })).toBeInTheDocument();
    expect(screen.getByText("Keine neuen Einreichungen.")).toBeInTheDocument();
  });

  test("renders applicant name and timestamp, with no workflow-status badge (every row is Neu)", () => {
    render(<DashboardNewSection items={[ITEM]} />);

    expect(screen.getByText("Anna Muster")).toBeInTheDocument();
    expect(screen.queryByText("Exportiert")).not.toBeInTheDocument();
    expect(screen.queryByText("In Nachreichung")).not.toBeInTheDocument();
  });

  test("falls back to the creation date when there is no last activity", () => {
    render(<DashboardNewSection items={[{ ...ITEM, lastActivityAt: null }]} />);

    expect(screen.getByText("Anna Muster")).toBeInTheDocument();
    expect(screen.queryByText("–")).not.toBeInTheDocument();
  });

  test("each row links to the applicant detail page, carrying the section for Previous/Next and back", () => {
    render(<DashboardNewSection items={[ITEM]} />);

    expect(screen.getByRole("link", { name: /Anna Muster/ })).toHaveAttribute(
      "href",
      `/office/applicants/${APPLICANT_ID}?from=dashboard-new&pos=0`,
    );
  });
});
