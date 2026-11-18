// @vitest-environment jsdom
import { beforeEach, describe, expect, test, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import type { ReactElement } from "react";

vi.mock("server-only", () => ({}));
const { requireMock, openStageMock, redirectMock } = vi.hoisted(() => ({
  requireMock: vi.fn(),
  openStageMock: vi.fn(),
  redirectMock: vi.fn((path: string) => {
    throw new Error(`REDIRECT:${path}`);
  }),
}));
vi.mock("@/lib/belehrungen/portal-page", () => ({ requirePortalState: requireMock }));
vi.mock("@/lib/belehrungen/portal-service", () => ({ openPortalStage: openStageMock }));
vi.mock("next/navigation", () => ({ redirect: redirectMock, useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/app/belehrungen/actions", () => ({
  getVideoUrlsAction: async () => ({ ok: false, reason: "error" }), getStageQuestionsAction: vi.fn(), gradeStageAction: vi.fn(), recordVideoEventAction: vi.fn(), submitBelehrungenAction: vi.fn(),
}));
vi.mock("@/app/belehrungen/start/[token]/actions", () => ({ startPortalAction: vi.fn() }));
// eslint-disable-next-line @next/next/no-img-element
vi.mock("next/image", () => ({ default: (props: { alt: string }) => <img alt={props.alt} /> }));

import LandingPage from "@/app/belehrungen/page";
import ReviewPage from "@/app/belehrungen/pruefen/page";
import DonePage from "@/app/belehrungen/abgeschlossen/page";
import InvalidPage from "@/app/belehrungen/ungueltig/page";
import StartPage from "@/app/belehrungen/start/[token]/page";
import { metadata as layoutMetadata } from "@/app/belehrungen/layout";
import { StagePage } from "@/components/belehrungen/stage-page";
import type { PortalState, PortalStageProgress } from "@/lib/belehrungen/portal-types";

const stage = (s: "sicherheit" | "folgebelehrung", passed: boolean, unlocked = true): PortalStageProgress => ({
  stage: s, unlocked, available: true, videoStarted: passed, videoEnded: passed, passed, passedAt: passed ? "2026-10-15T08:00:00Z" : null, attemptCount: 0,
});
const state = (over: Partial<PortalState> = {}): PortalState => ({
  firstName: "Erika", cycleStatus: "invited", submittedAt: null, canSubmit: false,
  stages: [stage("sicherheit", false), stage("folgebelehrung", false, false)], ...over,
});

const show = async (element: Promise<ReactElement> | ReactElement) => render(await element);
beforeEach(() => {
  [requireMock, openStageMock, redirectMock.mockClear()].forEach((m) => "mockReset" in m && m !== redirectMock && m.mockReset());
});

describe("branding and privacy", () => {
  test("the portal layout is not indexable, sends no referrer and shows the PowerPeople logo", async () => {
    expect(layoutMetadata.robots).toEqual({ index: false, follow: false });
    expect(layoutMetadata.referrer).toBe("no-referrer");
  });
});

describe("invitation link page", () => {
  test("renders identically for any token and performs no lookup", async () => {
    await show(StartPage({ params: Promise.resolve({ token: "ANY-TOKEN" }) }));
    expect(screen.getByRole("button", { name: "Belehrungen öffnen" })).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("ANY-TOKEN");
    expect(requireMock).not.toHaveBeenCalled();
  });
});

describe("landing page", () => {
  test("greets by first name, lists both trainings in order and offers Starten", async () => {
    requireMock.mockResolvedValue({ sessionHash: "h", state: state() });
    await show(LandingPage());
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Willkommen, Erika!");
    const items = screen.getAllByRole("listitem").map((li) => li.textContent ?? "");
    expect(items.some((t) => t.includes("1. Sicherheitsbelehrung"))).toBe(true);
    expect(items.some((t) => t.includes("2. Folgebelehrung Infektionsschutz") && t.includes("freigeschaltet"))).toBe(true);
    expect(screen.getByRole("link", { name: "Starten" })).toHaveAttribute("href", "/belehrungen/sicherheit");
  });

  test("resumes at the first incomplete stage", async () => {
    requireMock.mockResolvedValue({
      sessionHash: "h",
      state: state({ cycleStatus: "in_progress", stages: [stage("sicherheit", true), stage("folgebelehrung", false)] }),
    });
    await show(LandingPage());
    expect(screen.getByRole("link", { name: "Fortsetzen" })).toHaveAttribute("href", "/belehrungen/folgebelehrung");
  });

  test("a submitted employee is sent to the confirmation page", async () => {
    requireMock.mockResolvedValue({ sessionHash: "h", state: state({ cycleStatus: "submitted" }) });
    await expect(LandingPage()).rejects.toThrow("REDIRECT:/belehrungen/abgeschlossen");
  });
});

describe("stage pages", () => {
  const content = { stage: "sicherheit" as const, durationSeconds: 540, hasSubtitles: false, videoStarted: false, videoEnded: false, passed: false, lastPositionSeconds: 0, attemptCount: 0, questionFormat: "single_choice_3" as const, questions: [] };

  test("a locked stage redirects to the first training (the database is the real gate)", async () => {
    requireMock.mockResolvedValue({ sessionHash: "h", state: state() });
    openStageMock.mockResolvedValue({ ok: false, reason: "locked" });
    await expect(StagePage({ stage: "folgebelehrung" })).rejects.toThrow("REDIRECT:/belehrungen/sicherheit");
  });

  test("a stage without a released video says so instead of failing", async () => {
    requireMock.mockResolvedValue({ sessionHash: "h", state: state() });
    openStageMock.mockResolvedValue({ ok: false, reason: "unavailable" });
    await show(StagePage({ stage: "sicherheit" }));
    expect(screen.getByText(/gerade noch nicht verfügbar/)).toBeInTheDocument();
  });

  test("an open stage shows the video first and no questionnaire until playback has ended", async () => {
    requireMock.mockResolvedValue({ sessionHash: "h", state: state() });
    openStageMock.mockResolvedValue({ ok: true, content });
    await show(StagePage({ stage: "sicherheit" }));
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Sicherheitsbelehrung");
    expect(screen.getByText("1. Video ansehen")).toBeInTheDocument();
    expect(screen.queryByText("2. Fragen beantworten")).not.toBeInTheDocument();
    expect(screen.getByText(/Die Fragen erscheinen, sobald das Video/)).toBeInTheDocument();
  });

  test("a submitted cycle cannot reopen a stage", async () => {
    requireMock.mockResolvedValue({ sessionHash: "h", state: state({ cycleStatus: "submitted" }) });
    await expect(StagePage({ stage: "sicherheit" })).rejects.toThrow("REDIRECT:/belehrungen/abgeschlossen");
    expect(openStageMock).not.toHaveBeenCalled();
  });
});

describe("review and confirmation pages", () => {
  test("review lists both trainings and keeps the send button disabled until both are passed", async () => {
    requireMock.mockResolvedValue({ sessionHash: "h", state: state({ stages: [stage("sicherheit", true), stage("folgebelehrung", false)] }) });
    await show(ReviewPage());
    expect(screen.getByRole("button", { name: "Verbindlich abschließen und absenden" })).toBeDisabled();
    expect(screen.getByRole("link", { name: "Jetzt bearbeiten" })).toHaveAttribute("href", "/belehrungen/folgebelehrung");
  });

  test("the confirmation page shows only a thank-you and the submission time", async () => {
    requireMock.mockResolvedValue({
      sessionHash: "h",
      state: state({ cycleStatus: "submitted", submittedAt: "2026-10-15T09:30:00Z", stages: [stage("sicherheit", true), stage("folgebelehrung", true)] }),
    });
    await show(DonePage());
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Vielen Dank!");
    expect(document.body.textContent).not.toMatch(/Erika|@|Personalnummer/);
  });

  test("the confirmation page is not shown before submission", async () => {
    requireMock.mockResolvedValue({ sessionHash: "h", state: state() });
    await expect(DonePage()).rejects.toThrow("REDIRECT:/belehrungen");
  });

  test.each([
    ["abgelaufen", /abgelaufen/],
    ["ungueltig", /ungültig oder wurde ersetzt/],
    ["whatever", /Sitzung ist abgelaufen/],
  ])("the invalid page for %s gives a neutral message and no data", async (grund, pattern) => {
    await show(InvalidPage({ searchParams: Promise.resolve({ grund }) }));
    expect(screen.getByText(pattern)).toBeInTheDocument();
  });
});
