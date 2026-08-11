// @vitest-environment jsdom
import { describe, expect, test } from "vitest";
import { render, screen } from "@testing-library/react";
import { ApplicantOverviewSection } from "@/components/office/applicant-overview-section";
import { buildOfficeApplicantDetail } from "../helpers/office-applicant-detail-fixture";

describe("ApplicantOverviewSection", () => {
  test("shows the applicant id and formatted created/submitted/completed timestamps", () => {
    render(
      <ApplicantOverviewSection
        detail={buildOfficeApplicantDetail({
          submittedAt: "2026-08-05T10:00:00Z",
          completedAt: "2026-08-06T10:00:00Z",
        })}
      />,
    );

    expect(screen.getByText("11111111-1111-1111-1111-111111111111")).toBeInTheDocument();
    expect(screen.getByText("01.07.2026, 02:00")).toBeInTheDocument();
    expect(screen.getByText("05.08.2026, 12:00")).toBeInTheDocument();
    expect(screen.getByText("06.08.2026, 12:00")).toBeInTheDocument();
  });

  test("null submitted/completed timestamps render as the em-dash placeholder, not blank", () => {
    render(<ApplicantOverviewSection detail={buildOfficeApplicantDetail({ submittedAt: null, completedAt: null })} />);

    expect(screen.getAllByText("–")).toHaveLength(2);
  });
});
