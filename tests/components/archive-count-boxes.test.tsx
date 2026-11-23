// @vitest-environment jsdom
import { describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ rpc: vi.fn() }) }));
import { render, screen } from "@testing-library/react";
import { ArchiveCountBoxes } from "@/components/office/archive-count-boxes";
import type { ArchiveListParams } from "@/lib/office/archive-service";

const base: ArchiveListParams = { search: null, outcome: null, page: 1, view: "archive" };

describe("ArchiveCountBoxes", () => {
  test("shows all three counts as links to the three views", () => {
    render(<ArchiveCountBoxes overview={{ archiveTotal: 47, retentionTotal: 3, deletionReviewTotal: 16 }} params={base} />);
    expect(screen.getByTestId("archive-box-archive-count")).toHaveTextContent("47");
    expect(screen.getByTestId("archive-box-retention-count")).toHaveTextContent("3");
    expect(screen.getByTestId("archive-box-deletion_review-count")).toHaveTextContent("16");
    expect(screen.getByRole("link", { name: /Löschprüfung/ })).toHaveAttribute("href", "/office/archive?view=deletion_review");
    expect(screen.getByTestId("archive-box-archive")).toHaveAttribute("href", "/office/archive");
    expect(screen.getByTestId("archive-box-retention")).toHaveAttribute("href", "/office/archive?view=retention");
  });

  test("the middle box is labelled in German (Aufbewahrung); the internal view key stays 'retention'", () => {
    render(<ArchiveCountBoxes overview={{ archiveTotal: 1, retentionTotal: 2, deletionReviewTotal: 3 }} params={base} />);
    expect(screen.getByTestId("archive-box-retention")).toHaveTextContent("Aufbewahrung");
    expect(document.body.textContent).not.toMatch(/Retention/);
    expect(screen.getByTestId("archive-box-retention")).toHaveAttribute("href", "/office/archive?view=retention");
  });

  test("marks the selected view and keeps search and outcome when switching, restarting at page 1", () => {
    render(
      <ArchiveCountBoxes
        overview={{ archiveTotal: 5, retentionTotal: 2, deletionReviewTotal: 1 }}
        params={{ search: "anna", outcome: "nicht_angetreten", page: 4, view: "retention" }}
      />,
    );
    expect(screen.getByTestId("archive-box-retention")).toHaveAttribute("aria-current", "page");
    expect(screen.getByTestId("archive-box-archive")).not.toHaveAttribute("aria-current");
    expect(screen.getByTestId("archive-box-archive")).toHaveAttribute("href", "/office/archive?search=anna&outcome=nicht_angetreten");
    expect(screen.getByTestId("archive-box-retention")).toHaveAttribute("href", "/office/archive?search=anna&outcome=nicht_angetreten&view=retention");
  });

  test("the Löschprüfung box is selected by its view and keeps the filters when switching", () => {
    render(
      <ArchiveCountBoxes
        overview={{ archiveTotal: 9, retentionTotal: 4, deletionReviewTotal: 2 }}
        params={{ search: "anna", outcome: null, page: 3, view: "deletion_review" }}
      />,
    );
    expect(screen.getByTestId("archive-box-deletion_review")).toHaveAttribute("aria-current", "page");
    expect(screen.getByTestId("archive-box-retention")).not.toHaveAttribute("aria-current");
    expect(screen.getByTestId("archive-box-archive")).toHaveAttribute("href", "/office/archive?search=anna");
    expect(screen.getByTestId("archive-box-retention")).toHaveAttribute("href", "/office/archive?search=anna&view=retention");
    expect(screen.getByTestId("archive-box-deletion_review")).toHaveAttribute("href", "/office/archive?search=anna&view=deletion_review");
  });

  test("zero counts still render all boxes", () => {
    render(<ArchiveCountBoxes overview={{ archiveTotal: 0, retentionTotal: 0, deletionReviewTotal: 0 }} params={base} />);
    expect(screen.getByTestId("archive-box-archive-count")).toHaveTextContent("0");
    expect(screen.getByTestId("archive-box-retention-count")).toHaveTextContent("0");
    expect(screen.getByTestId("archive-box-deletion_review-count")).toHaveTextContent("0");
  });
});
