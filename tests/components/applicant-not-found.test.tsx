// @vitest-environment jsdom
import { describe, expect, test } from "vitest";
import { render, screen } from "@testing-library/react";
import { ApplicantNotFound } from "@/components/office/applicant-not-found";

describe("ApplicantNotFound", () => {
  test("shows a clear heading explaining the applicant was not found", () => {
    render(<ApplicantNotFound />);

    expect(screen.getByRole("heading", { name: "Bewerber:in nicht gefunden" })).toBeInTheDocument();
  });

  test("provides a keyboard-accessible link back to the applicant list", () => {
    render(<ApplicantNotFound />);

    const link = screen.getByRole("link", { name: /Zurück zu Bewerber:innen/ });
    expect(link).toHaveAttribute("href", "/office/applicants");
  });
});
