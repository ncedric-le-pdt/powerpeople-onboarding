// @vitest-environment jsdom
import { describe, expect, test } from "vitest";
import { render, screen } from "@testing-library/react";
import { BelehrungenProgressCard } from "@/components/office/belehrungen-progress-card";

describe("Office progress card", () => {
  test("uses 'Video bis zum Ende abgespielt' (never 'angesehen') and shows versions and per-training renewal", () => {
    render(
      <BelehrungenProgressCard
        progress={{
          cycleStatus: "submitted",
          submittedAt: "2026-10-15T09:30:00Z",
          confirmationTextVersion: "2026-10-provisional-1",
          stages: [
            { stage: "sicherheit", videoVersion: 2, questionSetVersion: 1, videoStartedAt: "2026-10-15T08:00:00Z", videoEndedAt: "2026-10-15T08:10:00Z", passedAt: "2026-10-15T08:15:00Z", attemptCount: 2, renewalDueOn: "2027-10-15" },
            { stage: "folgebelehrung", videoVersion: 1, questionSetVersion: 1, videoStartedAt: null, videoEndedAt: null, passedAt: null, attemptCount: 0, renewalDueOn: null },
          ],
        }}
      />,
    );
    const text = screen.getByTestId("belehrungen-progress").textContent ?? "";
    expect(text).toContain("Video bis zum Ende abgespielt");
    expect(text).not.toMatch(/angesehen/);
    expect(text).toContain("2 Versuche");
    expect(text).toContain("Video 2, Fragen 1");
    expect(text).toContain("Erneuerung fällig");
    expect(text).toContain("noch nicht");
    expect(text).toContain("Verbindlich abgegeben");
  });
});
