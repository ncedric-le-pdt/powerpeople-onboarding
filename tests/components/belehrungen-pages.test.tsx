// @vitest-environment jsdom
import { beforeEach, describe, expect, test, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import type { ReactElement } from "react";

const { countsMock, listMock, employeeMock, resolveMock, notFoundMock } = vi.hoisted(() => ({
  countsMock: vi.fn(),
  listMock: vi.fn(),
  employeeMock: vi.fn(),
  resolveMock: vi.fn(),
  notFoundMock: vi.fn(() => {
    throw new Error("NEXT_NOT_FOUND");
  }),
}));

vi.mock("@/lib/office/belehrungen-service", () => ({
  getOfficeBelehrungenCounts: countsMock,
  listOfficeBelehrungen: listMock,
  getOfficeBelehrungEmployee: employeeMock,
}));
vi.mock("@/lib/office/session", () => ({ resolveOfficeBranch: resolveMock }));
vi.mock("next/navigation", () => ({ notFound: notFoundMock }));

import OfficeBelehrungenPage from "@/app/office/(dashboard)/belehrungen/page";
import OfficeBelehrungEmployeePage from "@/app/office/(dashboard)/belehrungen/[applicantId]/page";

const APPLICANT_ID = "11111111-1111-1111-1111-111111111111";
const COUNTS = { exportiert: 2, geschickt: 0, noch_offen: 0, abgegeben: 0 };

async function renderList(searchParams: Record<string, string | string[]> = {}) {
  const element = (await OfficeBelehrungenPage({ searchParams: Promise.resolve(searchParams) })) as ReactElement | null;
  if (element) render(element);
  return element;
}

beforeEach(() => {
  [countsMock, listMock, employeeMock, resolveMock, notFoundMock].forEach((mock) => mock.mockClear());
  resolveMock.mockResolvedValue({ valid: true, branch: "Mannheim" });
  countsMock.mockResolvedValue(COUNTS);
});

describe("Belehrungen dashboard page", () => {
  test("opens on Exportiert, scoped to the session branch, with the four database-backed cards", async () => {
    listMock.mockResolvedValue({
      items: [
        {
          applicantId: APPLICANT_ID,
          firstName: "Erika",
          lastName: "Muster",
          personalnummer: "100234",
          exportedAt: "2026-10-01T10:00:00Z",
          cycleStatus: null,
          invitedAt: null,
          folgebelehrungCompletedAt: null,
          sicherheitsbelehrungCompletedAt: null,
          submittedAt: null,
          nextRenewalDueOn: null,
        },
      ],
      totalCount: 2,
      page: 1,
      pageSize: 25,
    });
    await renderList();

    expect(countsMock).toHaveBeenCalledWith("Mannheim");
    expect(listMock).toHaveBeenCalledWith("Mannheim", "exportiert", 1);
    expect(screen.getByRole("link", { name: /Exportiert/ })).toHaveTextContent("2");
    expect(screen.getByRole("link", { name: "Erika Muster" })).toHaveAttribute(
      "href",
      `/office/belehrungen/${APPLICANT_ID}`,
    );
  });

  test("an unknown ?view= falls back to Exportiert; a malformed ?page= to page 1", async () => {
    listMock.mockResolvedValue({ items: [], totalCount: 0, page: 1, pageSize: 25 });
    await renderList({ view: "evil", page: "-3" });

    expect(listMock).toHaveBeenCalledWith("Mannheim", "exportiert", 1);
  });

  test.each([
    ["geschickt", "Noch keine Belehrung verschickt"],
    ["noch_offen", "Keine offenen Belehrungen"],
    ["abgegeben", "Noch keine Belehrung abgegeben"],
  ])("the %s view shows its empty state when the database has no rows", async (view, title) => {
    listMock.mockResolvedValue({ items: [], totalCount: 0, page: 1, pageSize: 25 });
    await renderList({ view });

    expect(listMock).toHaveBeenCalledWith("Mannheim", view, 1);
    expect(screen.getByRole("heading", { name: title })).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  test("renders nothing when the branch cannot be resolved (the layout is the access gate)", async () => {
    resolveMock.mockResolvedValue({ valid: false });
    const element = await renderList();

    expect(element).toBeNull();
    expect(countsMock).not.toHaveBeenCalled();
    expect(listMock).not.toHaveBeenCalled();
  });

  test("a failed load propagates to the error boundary instead of rendering zero counts", async () => {
    countsMock.mockRejectedValue(new Error("Failed to load Belehrungen summary"));
    listMock.mockResolvedValue({ items: [], totalCount: 0, page: 1, pageSize: 25 });

    await expect(renderList()).rejects.toThrow("Failed to load Belehrungen summary");
  });
});

describe("Belehrungen employee page", () => {
  async function renderEmployee(applicantId: string) {
    const element = (await OfficeBelehrungEmployeePage({ params: Promise.resolve({ applicantId }) })) as ReactElement | null;
    if (element) render(element);
    return element;
  }

  test("shows exactly Name, Personalnummer, E-Mail and Telefon", async () => {
    employeeMock.mockResolvedValue({
      applicantId: APPLICANT_ID,
      firstName: "Erika",
      lastName: "Muster",
      personalnummer: "100234",
      email: "erika@example.invalid",
      phone: "+49 170 1234567",
    });
    await renderEmployee(APPLICANT_ID);

    expect(employeeMock).toHaveBeenCalledWith(APPLICANT_ID, "Mannheim");
    expect(screen.getAllByRole("term").map((term) => term.textContent)).toEqual([
      "Name:",
      "Personalnummer:",
      "E-Mail:",
      "Telefon:",
    ]);
    expect(screen.getByText("100234")).toBeInTheDocument();
    expect(screen.getByText("erika@example.invalid")).toBeInTheDocument();
    expect(screen.getByText("+49 170 1234567")).toBeInTheDocument();
  });

  test("lays the four fields out vertically in ONE column at every breakpoint and wraps long values", async () => {
    employeeMock.mockResolvedValue({
      applicantId: APPLICANT_ID,
      firstName: "Erika",
      lastName: "Muster",
      personalnummer: "100234",
      email: "a-very-long-address-without-any-break-opportunity@subdomain.example-company-name.invalid",
      phone: "+49 170 1234567",
    });
    await renderEmployee(APPLICANT_ID);

    const list = screen.getAllByRole("term")[0].closest("dl")!;
    expect(list.className).toContain("flex-col");
    expect(list.className).not.toMatch(/grid/);
    expect(list.className).not.toMatch(/(sm|md|lg|xl):/);
    expect(list.children).toHaveLength(4);
    // Rows are plain block flex rows stacked directly under each other.
    const rowOrder = Array.from(list.children).map((row) => row.firstElementChild!.textContent);
    expect(rowOrder).toEqual(["Name:", "Personalnummer:", "E-Mail:", "Telefon:"]);

    const email = screen.getByText(/a-very-long-address/);
    expect(email.tagName).toBe("DD");
    expect(email.className).toContain("overflow-wrap:anywhere");
    expect(email.parentElement!.className).toContain("min-w-0");
    expect(email.previousElementSibling!.textContent).toBe("E-Mail:");
  });

  test("missing email/phone render as a dash", async () => {
    employeeMock.mockResolvedValue({
      applicantId: APPLICANT_ID,
      firstName: "Erika",
      lastName: "Muster",
      personalnummer: "100234",
      email: null,
      phone: "  ",
    });
    await renderEmployee(APPLICANT_ID);

    expect(screen.getAllByText("–")).toHaveLength(2);
  });

  test("a malformed id is a 404 without ever querying the database", async () => {
    await expect(renderEmployee("not-a-uuid")).rejects.toThrow("NEXT_NOT_FOUND");
    expect(employeeMock).not.toHaveBeenCalled();
  });

  test("an unknown / other-branch / not-exported employee (service returns null) is a 404", async () => {
    employeeMock.mockResolvedValue(null);
    await expect(renderEmployee(APPLICANT_ID)).rejects.toThrow("NEXT_NOT_FOUND");
  });
});
