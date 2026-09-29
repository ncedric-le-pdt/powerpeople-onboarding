// @vitest-environment jsdom
import { describe, expect, test, vi } from "vitest";
import { render, screen } from "@testing-library/react";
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
});
