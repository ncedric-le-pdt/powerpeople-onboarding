// @vitest-environment jsdom
import type { ComponentProps } from "react";
import { describe, expect, test, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { ApplicantNavigation } from "@/components/office/applicant-navigation";

// next/link swallows `prefetch`; surface it so the test can assert it.
vi.mock("next/link", () => ({
  default: ({ prefetch, children, ...rest }: ComponentProps<"a"> & { prefetch?: boolean }) => (
    <a data-prefetch={String(prefetch)} {...rest}>
      {children}
    </a>
  ),
}));

const PREVIOUS = "/office/applicants/11111111-1111-1111-1111-111111111111?from=list&pos=0";
const NEXT = "/office/applicants/33333333-3333-3333-3333-333333333333?from=list&pos=2";

describe("ApplicantNavigation", () => {
  test("renders Previous and Next as links inside a labelled navigation landmark", () => {
    render(<ApplicantNavigation previousHref={PREVIOUS} nextHref={NEXT} position={2} totalCount={3} />);

    const nav = screen.getByRole("navigation", { name: "Bewerber:innen-Navigation" });
    expect(nav).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Vorherige Bewerber:in öffnen" })).toHaveAttribute("href", PREVIOUS);
    expect(screen.getByRole("link", { name: "Nächste Bewerber:in öffnen" })).toHaveAttribute("href", NEXT);
    expect(screen.getByText("2 von 3")).toBeInTheDocument();
  });

  test("at the first applicant, Previous is a disabled button, not a link", () => {
    render(<ApplicantNavigation previousHref={null} nextHref={NEXT} position={1} totalCount={3} />);

    expect(screen.queryByRole("link", { name: /Vorherige/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Vorherige Bewerber:in öffnen" })).toBeDisabled();
    expect(screen.getByRole("link", { name: "Nächste Bewerber:in öffnen" })).toBeInTheDocument();
  });

  test("at the last applicant, Next is a disabled button, not a link", () => {
    render(<ApplicantNavigation previousHref={PREVIOUS} nextHref={null} position={3} totalCount={3} />);

    expect(screen.queryByRole("link", { name: /Nächste/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Nächste Bewerber:in öffnen" })).toBeDisabled();
  });

  test("hides the position when the applicant is no longer part of the list", () => {
    render(<ApplicantNavigation previousHref={PREVIOUS} nextHref={NEXT} position={null} totalCount={2} />);

    expect(screen.queryByText(/ von /)).not.toBeInTheDocument();
  });

  test("visible text is part of each control's accessible name (label-in-name)", () => {
    render(<ApplicantNavigation previousHref={PREVIOUS} nextHref={NEXT} position={2} totalCount={3} />);

    expect(screen.getByRole("link", { name: /Vorherige/ })).toHaveTextContent("Vorherige");
    expect(screen.getByRole("link", { name: /Nächste/ })).toHaveTextContent("Nächste");
  });

  test("Previous and Next never prefetch the neighbouring detail pages (prefetch races the click navigation and can leave the page blank)", () => {
    render(<ApplicantNavigation previousHref={PREVIOUS} nextHref={NEXT} position={2} totalCount={3} />);

    expect(screen.getByRole("link", { name: "Vorherige Bewerber:in öffnen" })).toHaveAttribute("data-prefetch", "false");
    expect(screen.getByRole("link", { name: "Nächste Bewerber:in öffnen" })).toHaveAttribute("data-prefetch", "false");
  });
});
