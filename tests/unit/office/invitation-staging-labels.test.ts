import { describe, expect, test } from "vitest";
import type { OfficeInvitationListItem } from "@/lib/office/invitations-service";
import {
  canCorrectEmail,
  canEditApplicantEmail,
  canMarkOnboardingNotRequired,
  canReleaseOrDismissCandidate,
  canResendInvitation,
  canSendInvitation,
  canSendInvitationReminder,
  describeInvitationStatus,
  isOnboardingNotRequired,
  describeStagedReason,
  formatInvitationTechnicalState,
  INVITATION_CATEGORY_LABELS,
} from "@/lib/office/invitation-labels";
import { INVITATION_CATEGORIES } from "@/lib/office/invitation-list-params";

function item(overrides: Partial<OfficeInvitationListItem> = {}): OfficeInvitationListItem {
  return {
    inboundCandidateId: "c-1",
    zvooveResourceId: "100007136",
    zvooveOfficeId: 100,
    inboundStatus: "imported",
    inboundErrorCode: null,
    inboundAttemptCount: 1,
    inboundLastAttemptedAt: null,
    discoveredAt: "2026-10-07T12:00:00Z",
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
    invitationSentAt: "2026-10-07T12:01:00Z",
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
    ...overrides,
  };
}

const STAGED = item({
  inboundStatus: "awaiting_release",
  applicantId: null,
  applicantStatus: null,
  invitationStatus: null,
  stagedReason: "bootstrap",
  category: "awaiting_release",
});

describe("staging labels and predicates", () => {
  test("every category has a German label, including the two new ones", () => {
    for (const category of INVITATION_CATEGORIES) {
      expect(INVITATION_CATEGORY_LABELS[category]).toBeTruthy();
    }
    expect(INVITATION_CATEGORY_LABELS.awaiting_release).toBe("Wartet auf Freigabe");
    expect(INVITATION_CATEGORY_LABELS.dismissed).toBe("Nicht erforderlich");
  });

  test("awaiting_release is a warning that explains both decisions", () => {
    const status = describeInvitationStatus(STAGED);

    expect(status).toMatchObject({ label: "Wartet auf Freigabe", tone: "warning" });
    expect(status.explanation).toContain("Freigeben");
    expect(status.explanation).toContain("Nicht erforderlich");
  });

  test("a dismissed candidate uses the not-required tone and states that no invitation is sent", () => {
    const status = describeInvitationStatus(item({ inboundStatus: "dismissed", applicantId: null, invitationStatus: null }));

    expect(status).toMatchObject({ label: "Nicht erforderlich", tone: "not_required" });
    expect(status.explanation).toContain("keine Einladung");
  });

  test("both kinds of 'not required' are recognised alike; ordinary rows are not", () => {
    expect(isOnboardingNotRequired(item({ onboardingNotRequired: true, category: "dismissed" }))).toBe(true);
    expect(isOnboardingNotRequired(item({ inboundStatus: "dismissed", applicantId: null, category: "dismissed" }))).toBe(true);
    expect(isOnboardingNotRequired(item({}))).toBe(false);
    expect(isOnboardingNotRequired(item({ category: "awaiting_release" }))).toBe(false);
  });

  test("not-required onboarding overrides a 'sent' invitation status", () => {
    expect(describeInvitationStatus(item({ onboardingNotRequired: true })).tone).toBe("not_required");
    expect(describeInvitationStatus(item({ onboardingNotRequired: true })).label).toBe("Onboarding nicht erforderlich");
  });

  test("staged reasons are described in German and only for staged rows", () => {
    expect(describeStagedReason(STAGED)).toContain("noch keinen vollständigen Durchlauf");
    expect(describeStagedReason({ ...STAGED, stagedReason: "continuity_gap" })).toContain("nicht lückenlos");
    expect(describeStagedReason({ ...STAGED, stagedReason: "legacy_path" })).toContain("veralteten");
    expect(describeStagedReason(item({ stagedReason: "bootstrap" }))).toBeNull();
    expect(describeStagedReason({ ...STAGED, stagedReason: null })).toBeNull();
  });

  test("technical state keeps the staged reason and the not-required marker for support", () => {
    expect(formatInvitationTechnicalState(STAGED)).toBe("Import: awaiting_release · Zurückgehalten: bootstrap");
    expect(formatInvitationTechnicalState(item({ onboardingNotRequired: true }))).toContain("Onboarding: nicht erforderlich");
  });

  test("release/dismiss are offered only for awaiting_release rows", () => {
    expect(canReleaseOrDismissCandidate(STAGED)).toBe(true);
    for (const inboundStatus of ["imported", "dismissed", "discovered", "email_missing", "identity_conflict"]) {
      expect(canReleaseOrDismissCandidate(item({ inboundStatus }))).toBe(false);
    }
  });

  test("'not required' is offered only for an imported, in-progress applicant not yet marked", () => {
    expect(canMarkOnboardingNotRequired(item())).toBe(true);
    expect(canMarkOnboardingNotRequired(item({ onboardingNotRequired: true }))).toBe(false);
    expect(canMarkOnboardingNotRequired(item({ applicantStatus: "submitted" }))).toBe(false);
    expect(canMarkOnboardingNotRequired(item({ applicantId: null }))).toBe(false);
    expect(canMarkOnboardingNotRequired(STAGED)).toBe(false);
  });

  test("once onboarding is marked not required, no send / resend / remind / email-edit action is offered", () => {
    const notRequired = item({
      onboardingNotRequired: true,
      invitationStatus: "pending",
      emailCorrectedAfterSent: true,
    });

    expect(canSendInvitation(notRequired)).toBe(false);
    expect(canResendInvitation({ ...notRequired, invitationStatus: "sent" })).toBe(false);
    expect(canSendInvitationReminder({ ...notRequired, invitationStatus: "sent", emailCorrectedAfterSent: false })).toBe(false);
    expect(canEditApplicantEmail(notRequired)).toBe(false);
  });

  test("a staged row cannot be email-corrected or invited from the list", () => {
    expect(canCorrectEmail(STAGED)).toBe(false);
    expect(canSendInvitation(STAGED)).toBe(false);
    expect(canSendInvitationReminder(STAGED)).toBe(false);
  });
});
