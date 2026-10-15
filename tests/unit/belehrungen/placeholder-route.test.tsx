// @vitest-environment jsdom
import { beforeEach, describe, expect, test, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import type { ReactElement } from "react";

vi.mock("server-only", () => ({}));
const { validateMock } = vi.hoisted(() => ({ validateMock: vi.fn() }));
vi.mock("@/lib/office/belehrung-invitation-service", () => ({ validateBelehrungInvitationToken: validateMock }));

import Page, { metadata } from "@/app/belehrungen/start/[token]/page";

async function renderFor(token: string) {
  render((await Page({ params: Promise.resolve({ token }) })) as ReactElement);
}

beforeEach(() => validateMock.mockReset());

describe("B2 placeholder invitation route", () => {
  test("validates the token server-side and exposes no employee data", async () => {
    validateMock.mockResolvedValue("valid");
    await renderFor("TOKEN");
    expect(validateMock).toHaveBeenCalledWith("TOKEN");
    expect(screen.getByText(/noch nicht verfügbar/)).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("TOKEN");
  });

  test.each([
    ["expired", /abgelaufen/],
    ["invalid", /ungültig oder wurde ersetzt/],
  ] as const)("%s links get a neutral message", async (state, pattern) => {
    validateMock.mockResolvedValue(state);
    await renderFor("T");
    expect(screen.getByText(pattern)).toBeInTheDocument();
  });

  test("is not indexable and sends no referrer", () => {
    expect(metadata.robots).toEqual({ index: false, follow: false });
    expect(metadata.referrer).toBe("no-referrer");
  });
});
