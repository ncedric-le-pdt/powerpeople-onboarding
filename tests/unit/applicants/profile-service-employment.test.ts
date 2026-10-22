import { beforeEach, describe, expect, test, vi } from "vitest";

// saveEmployment hands the reconfirmation decision to the database as an explicit, REQUIRED option - never a
// default: true confirms the Nebenbeschäftigung answer, anything else sends null (which never confirms and
// clears an earlier confirmation).
const { rpcMock } = vi.hoisted(() => ({ rpcMock: vi.fn() }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ rpc: rpcMock, from: () => ({ select: vi.fn() }) }) }));

import { saveEmployment } from "@/lib/applicants/profile-service";
import type { EmploymentPayload } from "@/lib/onboarding/employment-schema";

const APPLICANT_ID = "33333333-3333-4333-8333-333333333333";
const PAYLOAD = {
  currentStatus: "job_seeking",
  otherCurrentStatus: null,
  desiredStartDate: null,
  hasSecondaryEmployment: true,
  secondaryEmploymentType: "mini_job",
  secondaryEmploymentOther: null,
  secondaryEmployerName: "Nebenjob GmbH",
  apprenticeshipCompanyName: null,
  currentEmployerName: null,
  currentEmploymentType: null,
  hadTempAgencyEmployment18m: false,
  priorAgencyEmployerName: null,
  priorAgencyFrom: null,
  priorAgencyTo: null,
  priorAgencyClientName: null,
  hadShortTermEmploymentThisYear: false,
  shortTermEmploymentDays: null,
  shortTermEmploymentYear: 2026,
} as unknown as EmploymentPayload;

beforeEach(() => {
  rpcMock.mockReset().mockResolvedValue({ error: null });
});

describe("saveEmployment — confirmation option", () => {
  test("secondaryQuestionConfirmed: true -> p_secondary_question_confirmed = true", async () => {
    expect(await saveEmployment(APPLICANT_ID, PAYLOAD, { secondaryQuestionConfirmed: true })).toEqual({ success: true });
    expect(rpcMock).toHaveBeenCalledWith("update_employment_v2", expect.objectContaining({ p_secondary_question_confirmed: true, p_has_secondary_employment: true }));
  });

  test("secondaryQuestionConfirmed: false -> null (never false, never true)", async () => {
    await saveEmployment(APPLICANT_ID, PAYLOAD, { secondaryQuestionConfirmed: false });
    expect(rpcMock.mock.calls[0][1].p_secondary_question_confirmed).toBeNull();
    expect(rpcMock.mock.calls[0][1].p_has_secondary_employment).toBe(true);
  });
});
