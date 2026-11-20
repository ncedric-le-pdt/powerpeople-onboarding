// @vitest-environment jsdom
import { describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ rpc: vi.fn() }) }));
import { render, screen } from "@testing-library/react";
import { ArchiveCountBoxes } from "@/components/office/archive-count-boxes";
import type { ArchiveListParams } from "@/lib/office/archive-service";

const base: ArchiveListParams = { search: null, outcome: null, page: 1, view: "archive" };

describe("ArchiveCountBoxes", () => {
  test("shows both counts as links to the two views", () => {
    render(<ArchiveCountBoxes overview={{ archiveTotal: 47, retentionTotal: 3 }} params={base} />);
    expect(screen.getByTestId("archive-box-archive-count")).toHaveTextContent("47");
    expect(screen.getByTestId("archive-box-retention-count")).toHaveTextContent("3");
    expect(screen.getByTestId("archive-box-archive")).toHaveAttribute("href", "/office/archive");
    expect(screen.getByTestId("archive-box-retention")).toHaveAttribute("href", "/office/archive?view=retention");
  });

  test("marks the selected view and keeps search and outcome when switching, restarting at page 1", () => {
    render(
      <ArchiveCountBoxes
        overview={{ archiveTotal: 5, retentionTotal: 2 }}
        params={{ search: "anna", outcome: "nicht_angetreten", page: 4, view: "retention" }}
      />,
    );
    expect(screen.getByTestId("archive-box-retention")).toHaveAttribute("aria-current", "page");
    expect(screen.getByTestId("archive-box-archive")).not.toHaveAttribute("aria-current");
    expect(screen.getByTestId("archive-box-archive")).toHaveAttribute("href", "/office/archive?search=anna&outcome=nicht_angetreten");
    expect(screen.getByTestId("archive-box-retention")).toHaveAttribute("href", "/office/archive?search=anna&outcome=nicht_angetreten&view=retention");
  });

  test("zero counts still render both boxes", () => {
    render(<ArchiveCountBoxes overview={{ archiveTotal: 0, retentionTotal: 0 }} params={base} />);
    expect(screen.getByTestId("archive-box-archive-count")).toHaveTextContent("0");
    expect(screen.getByTestId("archive-box-retention-count")).toHaveTextContent("0");
  });
});
