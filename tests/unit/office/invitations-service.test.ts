import { beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { rpcMock } = vi.hoisted(() => ({ rpcMock: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({ rpc: rpcMock }),
}));

import {
  dismissInboundCandidate,
  listOfficeInvitations,
  recordApplicantEmailCorrection,
  recordInboundEmailCorrection,
  releaseInboundCandidate,
  requestInvitationResend,
  suppressApplicantOnboarding,
} from "@/lib/office/invitations-service";
import { buildOfficeInvitationListHref, parseOfficeInvitationListParams } from "@/lib/office/invitation-list-params";

beforeEach(() => {
  rpcMock.mockReset();
});

const RPC_ITEM = {
  inbound_candidate_id: "c1",
  zvoove_resource_id: "100007136",
  zvoove_office_id: 100,
  inbound_status: "imported",
  inbound_error_code: null,
  inbound_attempt_count: 1,
  inbound_last_attempted_at: "2026-09-29T10:00:00+00:00",
  discovered_at: "2026-09-29T09:59:00+00:00",
  applicant_id: "a1",
  first_name: "Eva",
  last_name: "Muster",
  email: "eva@example.invalid",
  applicant_status: "in_progress",
  applicant_current_step: 1,
  personalnummer: "100007136",
  invitation_status: "sent",
  invitation_error_code: null,
  invitation_attempt_count: 1,
  invitation_last_attempted_at: "2026-09-29T10:01:00+00:00",
  invitation_sent_at: "2026-09-29T10:01:00+00:00",
  latest_attempt_status: "sent",
  latest_attempt_error_code: null,
  latest_attempt_at: "2026-09-29T10:01:00+00:00",
  corrected_email: null,
  corrected_at: null,
  corrected_by_name: null,
  correction_kind: null,
  onboarding_started: false,
  email_corrected_after_sent: false,
  staged_reason: null,
  zvoove_entry_date: null,
  onboarding_not_required: false,
  category: "sent",
};

describe("listOfficeInvitations", () => {
  test("passes the session branch and parsed filters to the RPC and maps the result", async () => {
    rpcMock.mockResolvedValue({ data: [{ items: [RPC_ITEM], total_count: "1" }], error: null });

    const result = await listOfficeInvitations("Mannheim", { search: "Eva", category: "sent", view: "active", page: 2 });

    expect(rpcMock).toHaveBeenCalledWith("office_list_zvoove_invitations", {
      p_search: "Eva",
      p_category: "sent",
      p_page: 2,
      p_page_size: 25,
      p_office_branch: "Mannheim",
      p_onboarding_view: "active",
    });
    expect(result.totalCount).toBe(1);
    expect(result.items[0]).toMatchObject({
      inboundCandidateId: "c1",
      personalnummer: "100007136",
      invitationStatus: "sent",
      invitationSentAt: "2026-09-29T10:01:00+00:00",
      category: "sent",
    });
  });

  test.each([
    ["active", "active"],
    ["not_required", "not_required"],
    ["all", null],
  ] as const)("view %s is sent to the RPC as p_onboarding_view=%s, so filtering happens before pagination", async (view, expected) => {
    rpcMock.mockResolvedValue({ data: [{ items: [], total_count: 0 }], error: null });

    await listOfficeInvitations("Mannheim", { search: "Eva", category: null, view, page: 3 });

    expect(rpcMock).toHaveBeenCalledWith(
      "office_list_zvoove_invitations",
      expect.objectContaining({ p_search: "Eva", p_page: 3, p_page_size: 25, p_onboarding_view: expected }),
    );
  });

  test("maps the suppression flag so suppressed rows stay recognizable", async () => {
    rpcMock.mockResolvedValue({
      data: [{ items: [{ ...RPC_ITEM, onboarding_not_required: true, category: "dismissed" }], total_count: 1 }],
      error: null,
    });
    const result = await listOfficeInvitations("Mannheim", { search: null, category: null, view: "not_required", page: 1 });
    expect(result.items[0]).toMatchObject({ onboardingNotRequired: true, category: "dismissed" });
  });

  test("throws (never an empty list) on an RPC error or an unexpected shape", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    rpcMock.mockResolvedValueOnce({ data: null, error: { code: "XX000" } });
    await expect(listOfficeInvitations("Mannheim", { search: null, category: null, view: "active", page: 1 })).rejects.toThrow();

    rpcMock.mockResolvedValueOnce({ data: [], error: null });
    await expect(listOfficeInvitations("Mannheim", { search: null, category: null, view: "active", page: 1 })).rejects.toThrow();
  });
});

describe("recordInboundEmailCorrection", () => {
  test.each(["recorded", "email_in_use", "not_correctable"])("returns the RPC outcome %s", async (outcome) => {
    rpcMock.mockResolvedValue({ data: [{ outcome }], error: null });

    await expect(recordInboundEmailCorrection("c1", "x@example.invalid", "u1", "Mannheim")).resolves.toBe(outcome);
    expect(rpcMock).toHaveBeenCalledWith("office_correct_zvoove_inbound_email", {
      p_inbound_candidate_id: "c1",
      p_email: "x@example.invalid",
      p_office_user_id: "u1",
      p_office_branch: "Mannheim",
    });
  });

  test("P0002 (unknown / other branch) maps to not_found", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { code: "P0002" } });
    await expect(recordInboundEmailCorrection("c1", "x@example.invalid", "u1", "Mannheim")).resolves.toBe("not_found");
  });

  test("any other error throws and logs only the error code", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    rpcMock.mockResolvedValue({ data: null, error: { code: "P0004", message: "invalid email" } });

    await expect(recordInboundEmailCorrection("c1", "x@example.invalid", "u1", "Mannheim")).rejects.toThrow();
    expect(JSON.stringify(consoleErrorSpy.mock.calls)).not.toContain("x@example.invalid");
  });
});

describe("parseOfficeInvitationListParams / buildOfficeInvitationListHref", () => {
  test("keeps valid values and degrades anything else to defaults", () => {
    expect(parseOfficeInvitationListParams({ q: "  Eva ", category: "action_required", page: "3" })).toEqual({
      search: "Eva",
      category: "action_required",
      view: "active",
      page: 3,
    });
    expect(parseOfficeInvitationListParams({ q: "   ", category: "bogus", page: "-1" })).toEqual({
      search: null,
      category: null,
      view: "active",
      page: 1,
    });
    expect(parseOfficeInvitationListParams({ q: "x".repeat(500) }).search).toHaveLength(200);
  });

  test("view defaults to active; only the three known values are accepted", () => {
    expect(parseOfficeInvitationListParams({}).view).toBe("active");
    expect(parseOfficeInvitationListParams({ view: "bogus" }).view).toBe("active");
    expect(parseOfficeInvitationListParams({ view: "not_required" }).view).toBe("not_required");
    expect(parseOfficeInvitationListParams({ view: ["all", "x"] }).view).toBe("all");
  });

  test("view survives search/category/page in URLs; the default is omitted", () => {
    expect(buildOfficeInvitationListHref({ view: "active" })).toBe("/office/invitations");
    expect(buildOfficeInvitationListHref({ search: "a", view: "all", page: 2 })).toBe("/office/invitations?q=a&view=all&page=2");
    expect(buildOfficeInvitationListHref({ category: "sent", view: "not_required" })).toBe(
      "/office/invitations?category=sent&view=not_required",
    );
  });

  test("builds URLs without empty/default params", () => {
    expect(buildOfficeInvitationListHref({})).toBe("/office/invitations");
    expect(buildOfficeInvitationListHref({ search: "a b", category: "sent", page: 2 })).toBe(
      "/office/invitations?q=a+b&category=sent&page=2",
    );
    expect(buildOfficeInvitationListHref({ page: 1 })).toBe("/office/invitations");
  });
});

describe("recordApplicantEmailCorrection", () => {
  test("passes ids/branch to the RPC and maps the outcome", async () => {
    rpcMock.mockResolvedValue({ data: [{ outcome: "recorded", invitation_was_sent: true }], error: null });
    await expect(recordApplicantEmailCorrection("c1", "x@example.invalid", "u1", "Mannheim")).resolves.toEqual({
      outcome: "recorded",
      invitationWasSent: true,
    });
    expect(rpcMock).toHaveBeenCalledWith("office_correct_applicant_email", {
      p_inbound_candidate_id: "c1",
      p_email: "x@example.invalid",
      p_office_user_id: "u1",
      p_office_branch: "Mannheim",
    });
  });

  test("P0002 maps to not_found; other errors throw without logging the email", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    rpcMock.mockResolvedValueOnce({ data: null, error: { code: "P0002" } });
    await expect(recordApplicantEmailCorrection("c1", "x@example.invalid", "u1", "Mannheim")).resolves.toEqual({
      outcome: "not_found",
      invitationWasSent: false,
    });
    rpcMock.mockResolvedValueOnce({ data: null, error: { code: "P0004", message: "invalid email" } });
    await expect(recordApplicantEmailCorrection("c1", "x@example.invalid", "u1", "Mannheim")).rejects.toThrow();
    expect(JSON.stringify(consoleErrorSpy.mock.calls)).not.toContain("x@example.invalid");
  });

  test("an unexpected outcome throws", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    rpcMock.mockResolvedValue({ data: [{ outcome: "merged" }], error: null });
    await expect(recordApplicantEmailCorrection("c1", "x@example.invalid", "u1", "Mannheim")).rejects.toThrow();
  });
});

describe("requestInvitationResend", () => {
  test("returns the applicant id when available, null otherwise", async () => {
    rpcMock.mockResolvedValueOnce({ data: [{ applicant_id: "a1" }], error: null });
    await expect(requestInvitationResend("c1", "u1", "Mannheim")).resolves.toBe("a1");
    expect(rpcMock).toHaveBeenCalledWith("office_request_zvoove_invitation_resend", {
      p_inbound_candidate_id: "c1",
      p_office_user_id: "u1",
      p_office_branch: "Mannheim",
    });
    rpcMock.mockResolvedValueOnce({ data: [], error: null });
    await expect(requestInvitationResend("c1", "u1", "Mannheim")).resolves.toBeNull();
    rpcMock.mockResolvedValueOnce({ data: null, error: { code: "P0002" } });
    await expect(requestInvitationResend("c1", "u1", "Mannheim")).resolves.toBeNull();
  });
});

describe("staging and suppression RPC wrappers", () => {
  test("list mapping carries the new staging and suppression fields", async () => {
    rpcMock.mockResolvedValue({
      data: [
        {
          items: [{ ...RPC_ITEM, category: "awaiting_release", staged_reason: "continuity_gap", zvoove_entry_date: "2026-10-06", onboarding_not_required: false }],
          total_count: "1",
        },
      ],
      error: null,
    });

    const result = await listOfficeInvitations("Mannheim", { search: null, category: "awaiting_release", view: "active", page: 1 });

    expect(result.items[0]).toMatchObject({ stagedReason: "continuity_gap", zvooveEntryDate: "2026-10-06", onboardingNotRequired: false });
  });

  test("an older RPC row without the new fields degrades to safe defaults", async () => {
    const legacyItem: Record<string, unknown> = { ...RPC_ITEM };
    delete legacyItem.staged_reason;
    delete legacyItem.zvoove_entry_date;
    delete legacyItem.onboarding_not_required;
    rpcMock.mockResolvedValue({ data: [{ items: [legacyItem], total_count: 1 }], error: null });

    const result = await listOfficeInvitations("Mannheim", { search: null, category: null, view: "active", page: 1 });

    expect(result.items[0]).toMatchObject({ stagedReason: null, zvooveEntryDate: null, onboardingNotRequired: false });
  });

  test.each([
    ["released", releaseInboundCandidate],
    ["already_released", releaseInboundCandidate],
    ["dismissed", releaseInboundCandidate],
    ["not_releasable", releaseInboundCandidate],
  ] as const)("release maps outcome %s and passes user/branch to the RPC", async (outcome, fn) => {
    rpcMock.mockResolvedValue({ data: [{ outcome }], error: null });

    expect(await fn("c1", "user-1", "Mannheim")).toBe(outcome);
    expect(rpcMock).toHaveBeenCalledWith("office_release_zvoove_inbound_candidate", {
      p_inbound_candidate_id: "c1",
      p_office_user_id: "user-1",
      p_office_branch: "Mannheim",
    });
  });

  test("P0002 is 'not_found' for every Office decision RPC", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { code: "P0002" } });

    expect(await releaseInboundCandidate("c1", "u", "Mannheim")).toBe("not_found");
    expect(await dismissInboundCandidate("c1", "u", "Mannheim")).toBe("not_found");
    expect(await suppressApplicantOnboarding("a1", "u", "Mannheim")).toEqual({ outcome: "not_found", reminderInFlight: false });
  });

  test("any other RPC error or an unexpected shape throws (never a silent success)", async () => {
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    rpcMock.mockResolvedValue({ data: null, error: { code: "57014" } });
    await expect(releaseInboundCandidate("c1", "u", "Mannheim")).rejects.toThrow();
    await expect(dismissInboundCandidate("c1", "u", "Mannheim")).rejects.toThrow();
    await expect(suppressApplicantOnboarding("a1", "u", "Mannheim")).rejects.toThrow();

    rpcMock.mockResolvedValue({ data: [{ outcome: "something_else" }], error: null });
    await expect(releaseInboundCandidate("c1", "u", "Mannheim")).rejects.toThrow();
    await expect(dismissInboundCandidate("c1", "u", "Mannheim")).rejects.toThrow();
    await expect(suppressApplicantOnboarding("a1", "u", "Mannheim")).rejects.toThrow();
    consoleSpy.mockRestore();
  });

  test.each(["dismissed", "already_dismissed", "not_dismissible"] as const)("dismiss maps outcome %s", async (outcome) => {
    rpcMock.mockResolvedValue({ data: [{ outcome }], error: null });

    expect(await dismissInboundCandidate("c1", "u", "Mannheim")).toBe(outcome);
  });

  test("suppress maps the outcome and the in-flight flag", async () => {
    rpcMock.mockResolvedValue({ data: [{ outcome: "suppressed", reminder_in_flight: true }], error: null });

    expect(await suppressApplicantOnboarding("a1", "user-1", "Mannheim")).toEqual({ outcome: "suppressed", reminderInFlight: true });
    expect(rpcMock).toHaveBeenCalledWith("office_suppress_applicant_onboarding", {
      p_applicant_id: "a1",
      p_office_user_id: "user-1",
      p_office_branch: "Mannheim",
    });
  });
});

describe("list params: the new categories", () => {
  test.each(["awaiting_release", "dismissed"])("category %s is accepted and round-trips through the URL", (category) => {
    const parsed = parseOfficeInvitationListParams({ category });
    expect(parsed.category).toBe(category);
    expect(buildOfficeInvitationListHref({ category: parsed.category })).toBe(`/office/invitations?category=${category}`);
  });
});
