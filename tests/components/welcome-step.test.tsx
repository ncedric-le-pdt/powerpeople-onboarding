// @vitest-environment jsdom
import { describe, expect, test } from "vitest";
import { render, screen } from "@testing-library/react";
import { WelcomeStep } from "@/components/onboarding/welcome-step";

const RESUME_TOKEN_ID = "11111111-1111-4111-8111-111111111111";

const OVERVIEW_ITEMS = [
  "Persönliche Angaben",
  "Adresse & Kontakt",
  "Beschäftigung",
  "Bank & Steuer",
  "Weitere Angaben",
  "Dokumente",
  "Prüfung",
];

describe("WelcomeStep", () => {
  test("displays the personalized heading when firstName is present", () => {
    render(<WelcomeStep resumeTokenId={RESUME_TOKEN_ID} firstName="Anaïs" />);

    expect(screen.getByRole("heading", { name: "Willkommen bei PowerPeople, Anaïs!" })).toBeInTheDocument();
  });

  test("falls back to a generic heading when firstName is null — never renders an empty/awkward name", () => {
    render(<WelcomeStep resumeTokenId={RESUME_TOKEN_ID} firstName={null} />);

    expect(screen.getByRole("heading", { name: "Willkommen bei PowerPeople!" })).toBeInTheDocument();
    expect(screen.queryByText(/,\s*!/)).not.toBeInTheDocument();
  });

  test("falls back to a generic heading when firstName is blank/whitespace-only", () => {
    render(<WelcomeStep resumeTokenId={RESUME_TOKEN_ID} firstName="   " />);

    expect(screen.getByRole("heading", { name: "Willkommen bei PowerPeople!" })).toBeInTheDocument();
  });

  test("displays the approved overview items", () => {
    render(<WelcomeStep resumeTokenId={RESUME_TOKEN_ID} firstName={null} />);

    for (const item of OVERVIEW_ITEMS) {
      expect(screen.getByText(item)).toBeInTheDocument();
    }
  });

  test("CTA says 'Onboarding starten' and links to this applicant's personal-data step", () => {
    render(<WelcomeStep resumeTokenId={RESUME_TOKEN_ID} firstName={null} />);

    const cta = screen.getByRole("link", { name: "Onboarding starten" });
    expect(cta).toHaveAttribute("href", `/onboarding/${RESUME_TOKEN_ID}/personal-data`);
  });

  test("never asks for email or phone", () => {
    render(<WelcomeStep resumeTokenId={RESUME_TOKEN_ID} firstName="Anaïs" />);

    expect(screen.queryByLabelText(/E-Mail/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/Telefon/i)).not.toBeInTheDocument();
  });
});
