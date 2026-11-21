// @vitest-environment jsdom
import { describe, expect, test, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { usePathname } from "next/navigation";
import { OfficeSidebar } from "@/components/office/office-sidebar";

vi.mock("next/navigation", () => ({
  usePathname: vi.fn(),
}));

const mockedUsePathname = vi.mocked(usePathname);

describe("OfficeSidebar", () => {
  test("renders the Dashboard nav item linking to /office", () => {
    mockedUsePathname.mockReturnValue("/office");
    render(<OfficeSidebar isOpen={false} onClose={vi.fn()} />);

    const link = screen.getByRole("link", { name: "Dashboard" });
    expect(link).toHaveAttribute("href", "/office");
  });

  test("marks the Dashboard link active when the current pathname matches its href", () => {
    mockedUsePathname.mockReturnValue("/office");
    render(<OfficeSidebar isOpen={false} onClose={vi.fn()} />);

    const link = screen.getByRole("link", { name: "Dashboard" });
    expect(link).toHaveAttribute("aria-current", "page");
    expect(link.className).toMatch(/text-brand-pink/);
  });

  test("does not mark the Dashboard link active when the current pathname differs", () => {
    mockedUsePathname.mockReturnValue("/office/some-other-route");
    render(<OfficeSidebar isOpen={false} onClose={vi.fn()} />);

    const link = screen.getByRole("link", { name: "Dashboard" });
    expect(link).not.toHaveAttribute("aria-current");
    expect(link.className).not.toMatch(/text-brand-pink/);
  });

  test("renders the Bewerber:innen nav item linking to /office/applicants", () => {
    mockedUsePathname.mockReturnValue("/office");
    render(<OfficeSidebar isOpen={false} onClose={vi.fn()} />);

    const link = screen.getByRole("link", { name: "Bewerber:innen" });
    expect(link).toHaveAttribute("href", "/office/applicants");
  });

  test("marks the Bewerber:innen link active when the current pathname matches its href", () => {
    mockedUsePathname.mockReturnValue("/office/applicants");
    render(<OfficeSidebar isOpen={false} onClose={vi.fn()} />);

    const link = screen.getByRole("link", { name: "Bewerber:innen" });
    expect(link).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("link", { name: "Dashboard" })).not.toHaveAttribute("aria-current");
  });

  test("renders the Archiv nav item linking to /office/archive, next to Exportverlauf", () => {
    mockedUsePathname.mockReturnValue("/office");
    render(<OfficeSidebar isOpen={false} onClose={vi.fn()} />);
    const link = screen.getByRole("link", { name: "Archiv" });
    expect(link).toHaveAttribute("href", "/office/archive");
    const labels = screen.getAllByRole("link").map((l) => l.textContent);
    expect(labels.indexOf("Archiv")).toBe(labels.indexOf("Exportverlauf") + 1);
    void link;
  });

  test("renders the Exportverlauf nav item linking to /office/export-history", () => {
    mockedUsePathname.mockReturnValue("/office");
    render(<OfficeSidebar isOpen={false} onClose={vi.fn()} />);

    const link = screen.getByRole("link", { name: "Exportverlauf" });
    expect(link).toHaveAttribute("href", "/office/export-history");
  });

  test("marks the Exportverlauf link active when the current pathname matches its href", () => {
    mockedUsePathname.mockReturnValue("/office/export-history");
    render(<OfficeSidebar isOpen={false} onClose={vi.fn()} />);

    const link = screen.getByRole("link", { name: "Exportverlauf" });
    expect(link).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("link", { name: "Dashboard" })).not.toHaveAttribute("aria-current");
    expect(screen.getByRole("link", { name: "Bewerber:innen" })).not.toHaveAttribute("aria-current");
  });

  test("renders the Kommunikationsverlauf nav item linking to /office/communication-history", () => {
    mockedUsePathname.mockReturnValue("/office");
    render(<OfficeSidebar isOpen={false} onClose={vi.fn()} />);

    const link = screen.getByRole("link", { name: "Kommunikationsverlauf" });
    expect(link).toHaveAttribute("href", "/office/communication-history");
  });

  test("marks the Kommunikationsverlauf link active when the current pathname matches its href", () => {
    mockedUsePathname.mockReturnValue("/office/communication-history");
    render(<OfficeSidebar isOpen={false} onClose={vi.fn()} />);

    const link = screen.getByRole("link", { name: "Kommunikationsverlauf" });
    expect(link).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("link", { name: "Dashboard" })).not.toHaveAttribute("aria-current");
    expect(screen.getByRole("link", { name: "Exportverlauf" })).not.toHaveAttribute("aria-current");
  });

  test("renders the Einladungen nav item linking to /office/invitations and marks it active there (Ticket P1-C)", () => {
    mockedUsePathname.mockReturnValue("/office/invitations");
    render(<OfficeSidebar isOpen={false} onClose={vi.fn()} />);

    const link = screen.getByRole("link", { name: "Einladungen" });
    expect(link).toHaveAttribute("href", "/office/invitations");
    expect(link).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("link", { name: "Bewerber:innen" })).not.toHaveAttribute("aria-current");
  });

  test("renders a bold BELEHRUNGEN section heading with the Belehrungen item beneath it", () => {
    mockedUsePathname.mockReturnValue("/office");
    render(<OfficeSidebar isOpen={false} onClose={vi.fn()} />);

    const heading = screen.getByText("BELEHRUNGEN");
    expect(heading.className).toMatch(/font-bold/);

    const section = screen.getByRole("navigation", { name: "BELEHRUNGEN" });
    const link = within(section).getByRole("link", { name: "Belehrungen" });
    expect(link).toHaveAttribute("href", "/office/belehrungen");
    expect(link).not.toHaveAttribute("aria-current");
  });

  test.each(["/office/belehrungen", "/office/belehrungen/11111111-1111-1111-1111-111111111111"])(
    "marks the Belehrungen link active on %s and leaves the main navigation inactive",
    (pathname) => {
      mockedUsePathname.mockReturnValue(pathname);
      render(<OfficeSidebar isOpen={false} onClose={vi.fn()} />);

      expect(screen.getByRole("link", { name: "Belehrungen" })).toHaveAttribute("aria-current", "page");
      expect(screen.getByRole("link", { name: "Dashboard" })).not.toHaveAttribute("aria-current");
    },
  );

  test("the BELEHRUNGEN section is separated from the main navigation by a clear vertical gap, without extra separators", () => {
    mockedUsePathname.mockReturnValue("/office");
    render(<OfficeSidebar isOpen={false} onClose={vi.fn()} />);

    const main = screen.getAllByRole("navigation")[0];
    const section = screen.getByRole("navigation", { name: "BELEHRUNGEN" });
    expect(main.nextElementSibling).toBe(section);
    // ~5 cm (189px) visible gap: margin on the group, no padding on either
    // side of it, and a scrollable aside so the lower group stays reachable.
    expect(section.className).toContain("mt-[189px]");
    expect(section.className).not.toMatch(/(^|\s)mt-8(\s|$)/);
    expect(section.className).toContain("pt-0");
    expect(main.className).toContain("pb-0");
    expect(screen.getByLabelText("Hauptnavigation").className).toContain("overflow-y-auto");
    expect(section.className).not.toMatch(/border-t|divide-/);
    expect(section.querySelector("hr")).toBeNull();
  });

  test("the existing main navigation items are unchanged", () => {
    mockedUsePathname.mockReturnValue("/office");
    render(<OfficeSidebar isOpen={false} onClose={vi.fn()} />);

    const hrefs = within(screen.getAllByRole("navigation")[0])
      .getAllByRole("link")
      .map((link) => link.getAttribute("href"));
    expect(hrefs).toEqual([
      "/office",
      "/office/applicants",
      "/office/updates",
      "/office/invitations",
      "/office/export-history",
      "/office/archive",
      "/office/communication-history",
    ]);
  });

  test("does not mark the Belehrungen link active for an unrelated path that merely shares the prefix text", () => {
    mockedUsePathname.mockReturnValue("/office/belehrungen-archiv");
    render(<OfficeSidebar isOpen={false} onClose={vi.fn()} />);

    expect(screen.getByRole("link", { name: "Belehrungen" })).not.toHaveAttribute("aria-current");
  });

  test("does not render a backdrop when closed", () => {
    mockedUsePathname.mockReturnValue("/office");
    const { container } = render(<OfficeSidebar isOpen={false} onClose={vi.fn()} />);

    expect(container.querySelector('div[aria-hidden="true"]')).not.toBeInTheDocument();
  });

  test("clicking the backdrop calls onClose when open", async () => {
    const user = userEvent.setup();
    mockedUsePathname.mockReturnValue("/office");
    const onClose = vi.fn();
    const { container } = render(<OfficeSidebar isOpen={true} onClose={onClose} />);

    const backdrop = container.querySelector('div[aria-hidden="true"]');
    expect(backdrop).toBeInTheDocument();
    await user.click(backdrop!);

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test("clicking the mobile close button calls onClose", async () => {
    const user = userEvent.setup();
    mockedUsePathname.mockReturnValue("/office");
    const onClose = vi.fn();
    render(<OfficeSidebar isOpen={true} onClose={onClose} />);

    await user.click(screen.getByRole("button", { name: "Menü schließen" }));

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  describe("retention badge on Archiv", () => {
    test("shows the number of outstanding reviews without changing the link name", () => {
      mockedUsePathname.mockReturnValue("/office");
      render(<OfficeSidebar isOpen={false} onClose={vi.fn()} retentionReviewCount={4} />);
      const link = screen.getByRole("link", { name: "Archiv" });
      expect(link).toHaveAttribute("href", "/office/archive");
      expect(within(link).getByTestId("archive-retention-badge")).toHaveTextContent("4");
      expect(link).toHaveAccessibleDescription("4 offene Aufbewahrungsprüfungen");
    });

    test("says '1 offene Aufbewahrungsprüfung' for a single case", () => {
      mockedUsePathname.mockReturnValue("/office");
      render(<OfficeSidebar isOpen={false} onClose={vi.fn()} retentionReviewCount={1} />);
      expect(screen.getByRole("link", { name: "Archiv" })).toHaveAccessibleDescription("1 offene Aufbewahrungsprüfung");
    });

    test.each([0, null, undefined])("shows no badge for %s", (count) => {
      mockedUsePathname.mockReturnValue("/office");
      render(<OfficeSidebar isOpen={false} onClose={vi.fn()} retentionReviewCount={count as number | null | undefined} />);
      expect(screen.queryByTestId("archive-retention-badge")).not.toBeInTheDocument();
      expect(screen.getByRole("link", { name: "Archiv" })).not.toHaveAttribute("aria-describedby");
    });
  });
});
