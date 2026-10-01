// @vitest-environment jsdom
import { describe, expect, test } from "vitest";
import { render, screen } from "@testing-library/react";
import { ApplicantDetailHeader } from "@/components/office/applicant-detail-header";
import { buildOfficeApplicantDetail } from "../helpers/office-applicant-detail-fixture";

describe("ApplicantDetailHeader", () => {
  test("renders the applicant's name, email, status badge, step, and last activity", () => {
    render(<ApplicantDetailHeader detail={buildOfficeApplicantDetail()} />);

    expect(screen.getByRole("heading", { name: "Anna Muster" })).toBeInTheDocument();
    expect(screen.getByText("anna@example.invalid")).toBeInTheDocument();
    expect(screen.getByText("In Bearbeitung")).toBeInTheDocument();
    expect(screen.getByText("Schritt 3")).toBeInTheDocument();
    expect(screen.getByText(/Letzte Aktivität:/)).toBeInTheDocument();
  });

  // UX refinement ticket, Change 6: no percentage anywhere, only the
  // plain step number.
  test("never renders a percentage", () => {
    render(<ApplicantDetailHeader detail={buildOfficeApplicantDetail()} />);

    expect(screen.queryByText(/%/)).not.toBeInTheDocument();
  });

  test("the back link is a real, keyboard-accessible link to /office/applicants", () => {
    render(<ApplicantDetailHeader detail={buildOfficeApplicantDetail()} />);

    const link = screen.getByRole("link", { name: /Zurück zu Bewerber:innen/ });
    expect(link).toHaveAttribute("href", "/office/applicants");
  });

  test("a backLink prop changes the destination and label (e.g. back to Aktualisierung)", () => {
    render(
      <ApplicantDetailHeader
        detail={buildOfficeApplicantDetail()}
        backLink={{ href: "/office/updates", label: "Zurück zur Aktualisierung" }}
      />,
    );

    expect(screen.getByRole("link", { name: /Zurück zur Aktualisierung/ })).toHaveAttribute("href", "/office/updates");
    expect(screen.queryByRole("link", { name: /Zurück zu Bewerber:innen/ })).not.toBeInTheDocument();
  });

  test("falls back to the em-dash placeholder when the applicant has no name yet", () => {
    render(<ApplicantDetailHeader detail={buildOfficeApplicantDetail({ firstName: null, lastName: null })} />);

    expect(screen.getByRole("heading", { name: "–" })).toBeInTheDocument();
  });
});
