// @vitest-environment jsdom
import { beforeEach, describe, expect, test, vi } from "vitest";
import { act, render as rtlRender, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect, useState } from "react";
import type { OfficeInvitationListItem } from "@/lib/office/invitations-service";

const { mockNotRequired, nav } = vi.hoisted(() => ({
  mockNotRequired: vi.fn(),
  nav: { refresh: (() => {}) as () => void, query: "" },
}));
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(nav.query),
  useRouter: () => ({ refresh: () => nav.refresh(), push: vi.fn() }),
}));
vi.mock("@/app/office/(dashboard)/invitations/actions", () => ({
  correctInboundEmailAction: vi.fn(),
  sendInvitationAction: vi.fn(),
  correctApplicantEmailAction: vi.fn(),
  resendInvitationAction: vi.fn(),
  sendInvitationReminderAction: vi.fn(),
  releaseCandidateAction: vi.fn(),
  dismissCandidateAction: vi.fn(),
  markOnboardingNotRequiredAction: mockNotRequired,
}));

import { InvitationNoticeBanner, InvitationNoticeProvider } from "@/components/office/invitation-notice";
import { InvitationTable } from "@/components/office/invitation-table";

const LAST_ROW = {
  inboundCandidateId: "c-1",
  zvooveResourceId: "100007136",
  zvooveOfficeId: 100,
  inboundStatus: "imported",
  inboundErrorCode: null,
  inboundAttemptCount: 1,
  inboundLastAttemptedAt: "2026-09-29T10:00:00Z",
  discoveredAt: "2026-09-29T09:59:00Z",
  applicantId: "a-1",
  firstName: "Eva",
  lastName: "Muster",
  email: "eva@example.invalid",
  applicantStatus: "in_progress",
  applicantCurrentStep: 1,
  personalnummer: "100007136",
  invitationStatus: "sent",
  invitationErrorCode: null,
  invitationAttemptCount: 1,
  invitationLastAttemptedAt: null,
  invitationSentAt: "2026-09-29T10:01:00Z",
  latestAttemptStatus: "sent",
  latestAttemptErrorCode: null,
  latestAttemptAt: null,
  correctedEmail: null,
  correctedAt: null,
  correctedByName: null,
  correctionKind: null,
  onboardingStarted: false,
  emailCorrectedAfterSent: false,
  stagedReason: null,
  zvooveEntryDate: null,
  onboardingNotRequired: false,
  category: "sent",
} as OfficeInvitationListItem;

/** Stands in for the page: refresh() re-renders the server tree with the row gone (Aktiv view). */
function PageHarness() {
  const [items, setItems] = useState([LAST_ROW]);
  useEffect(() => {
    nav.refresh = () => setItems([]);
  }, []);
  return (
    <InvitationNoticeProvider>
      <InvitationNoticeBanner />
      {items.length === 0 ? <h2>Noch keine Kandidat:innen aus zvoove</h2> : <InvitationTable items={items} />}
    </InvitationNoticeProvider>
  );
}

beforeEach(() => {
  nav.query = "";
  mockNotRequired.mockReset();
});

describe("confirmation after marking the last visible applicant 'nicht erforderlich'", () => {
  test("the success message stays after the row — and the whole table — is gone, next to the empty state", async () => {
    mockNotRequired.mockResolvedValue({ success: true, message: "Das Onboarding wurde als „nicht erforderlich“ markiert." });
    const user = userEvent.setup();
    rtlRender(<PageHarness />);

    await user.click(screen.getByRole("button", { name: "Onboarding nicht erforderlich" }));
    await user.click(screen.getByRole("button", { name: "Als nicht erforderlich markieren" }));

    expect(await screen.findByRole("status")).toHaveTextContent("als „nicht erforderlich“ markiert");
    expect(screen.getByRole("heading", { name: "Noch keine Kandidat:innen aus zvoove" })).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    expect(screen.queryByText("Eva Muster")).not.toBeInTheDocument();
    expect(screen.getAllByRole("status")).toHaveLength(1);
  });

  test("a failure shows no success banner and keeps the row", async () => {
    mockNotRequired.mockResolvedValue({ success: false, error: "Nicht möglich." });
    const user = userEvent.setup();
    rtlRender(<PageHarness />);

    await user.click(screen.getByRole("button", { name: "Onboarding nicht erforderlich" }));
    await user.click(screen.getByRole("button", { name: "Als nicht erforderlich markieren" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Nicht möglich.");
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(screen.getByRole("table")).toBeInTheDocument();
  });

  test("the message belongs to the page it was shown on and disappears when the filters change", async () => {
    mockNotRequired.mockResolvedValue({ success: true, message: "Das Onboarding wurde als „nicht erforderlich“ markiert." });
    const user = userEvent.setup();
    const { rerender } = rtlRender(<PageHarness />);
    await user.click(screen.getByRole("button", { name: "Onboarding nicht erforderlich" }));
    await user.click(screen.getByRole("button", { name: "Als nicht erforderlich markieren" }));
    expect(await screen.findByRole("status")).toBeInTheDocument();

    nav.query = "view=all";
    await act(async () => rerender(<PageHarness />));

    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });
});
