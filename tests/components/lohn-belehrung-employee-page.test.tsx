// @vitest-environment jsdom
import { beforeEach, describe, expect, test, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import type { ReactElement } from "react";

const { sessionMock, employeeMock, progressMock, notFoundMock } = vi.hoisted(() => ({
  sessionMock: vi.fn(),
  employeeMock: vi.fn(),
  progressMock: vi.fn(),
  notFoundMock: vi.fn(() => {
    throw new Error("NEXT_NOT_FOUND");
  }),
}));

vi.mock("@/lib/lohn/session", () => ({ verifyLohnSession: sessionMock }));
vi.mock("@/lib/office/belehrungen-service", () => ({
  getOfficeBelehrungEmployee: employeeMock,
  getOfficeBelehrungProgress: progressMock,
}));
vi.mock("next/navigation", () => ({ notFound: notFoundMock }));

import LohnBelehrungEmployeePage from "@/app/lohn/(dashboard)/belehrungen/[applicantId]/page";

const ID = "11111111-1111-1111-1111-111111111111";

async function renderPage(applicantId: string) {
  const element = (await LohnBelehrungEmployeePage({ params: Promise.resolve({ applicantId }) })) as ReactElement | null;
  if (element) render(element);
  return element;
}

beforeEach(() => {
  [sessionMock, employeeMock, progressMock, notFoundMock].forEach((m) => m.mockClear());
  sessionMock.mockResolvedValue({ valid: true, userId: "lohn-1", branch: "Mannheim" });
  progressMock.mockResolvedValue(null);
});

describe("Lohn Belehrungen employee page (read-only)", () => {
  test("shows the requested employee, scoped to the session's branch, with no actions", async () => {
    employeeMock.mockResolvedValue({ applicantId: ID, firstName: "Erika", lastName: "Muster", personalnummer: "100234", email: "e@example.test", phone: null });
    await renderPage(ID);

    expect(employeeMock).toHaveBeenCalledWith(ID, "Mannheim");
    expect(screen.getByRole("heading", { name: "Erika Muster" })).toBeInTheDocument();
    expect(screen.getByTestId("employee-fields")).toHaveTextContent("100234");
    expect(screen.queryAllByRole("button")).toHaveLength(0);
    expect(screen.getByRole("link", { name: /Zurück zu Belehrungen/ })).toHaveAttribute("href", "/lohn/belehrungen");
  });

  test("an unknown, other-branch or unexported employee is a real 404", async () => {
    employeeMock.mockResolvedValue(null);
    await expect(renderPage(ID)).rejects.toThrow("NEXT_NOT_FOUND");
  });

  test("a malformed id never reaches the database", async () => {
    await expect(renderPage("not-a-uuid")).rejects.toThrow("NEXT_NOT_FOUND");
    expect(employeeMock).not.toHaveBeenCalled();
  });

  test("renders nothing without a Lohn session", async () => {
    sessionMock.mockResolvedValue({ valid: false });
    expect(await renderPage(ID)).toBeNull();
    expect(employeeMock).not.toHaveBeenCalled();
  });
});
