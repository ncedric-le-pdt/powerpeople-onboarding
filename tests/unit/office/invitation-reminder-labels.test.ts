import { describe, expect, test } from "vitest";
import { canSendInvitationReminder } from "@/lib/office/invitation-labels";
import type { OfficeInvitationListItem } from "@/lib/office/invitations-service";

function item(overrides: Partial<OfficeInvitationListItem>): OfficeInvitationListItem {
  return {
    inboundStatus: "imported",
    applicantId: "a-1",
    applicantStatus: "in_progress",
    invitationStatus: "sent",
    ...overrides,
  } as OfficeInvitationListItem;
}

describe("canSendInvitationReminder", () => {
  test("offered for an in-progress applicant whose invitation was sent — started or not", () => {
    expect(canSendInvitationReminder(item({}))).toBe(true);
    expect(canSendInvitationReminder(item({ onboardingStarted: true, applicantCurrentStep: 4 }))).toBe(true);
  });

  test.each(["submitted", "completed", "archived"])("never for %s", (applicantStatus) => {
    expect(canSendInvitationReminder(item({ applicantStatus }))).toBe(false);
  });

  test.each([null, "pending", "claimed", "failed", "blocked_data"])("never while the invitation is %s", (invitationStatus) => {
    expect(canSendInvitationReminder(item({ invitationStatus }))).toBe(false);
  });

  test("never after the email was corrected following the send — until the corrected address got its invitation", () => {
    expect(canSendInvitationReminder(item({ emailCorrectedAfterSent: true }))).toBe(false);
    expect(canSendInvitationReminder(item({ emailCorrectedAfterSent: false }))).toBe(true);
  });

  test("never without an imported applicant", () => {
    expect(canSendInvitationReminder(item({ applicantId: null }))).toBe(false);
    expect(canSendInvitationReminder(item({ inboundStatus: "email_missing" }))).toBe(false);
  });
});
