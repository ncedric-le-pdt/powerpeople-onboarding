import { beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));
const { verifyOffice, listApplicants } = vi.hoisted(() => ({ verifyOffice: vi.fn(), listApplicants: vi.fn() }));
vi.mock("@/lib/office/session", () => ({ verifyOfficeSession: verifyOffice }));
vi.mock("@/lib/office/applicants-list-service", () => ({ listOfficeApplicants: listApplicants }));

import { searchApplicantSuggestionsAction } from "@/app/office/(dashboard)/applicants/actions";

const item = (id: string, extra: object = {}) => ({ applicantId: id, firstName: "A", lastName: id, email: `${id}@example.invalid`, ...extra });

beforeEach(() => {
  verifyOffice.mockReset();
  listApplicants.mockReset();
  verifyOffice.mockResolvedValue({ valid: true, branch: "Hannover" });
});

describe("searchApplicantSuggestionsAction finds concluded applicants too", () => {
  test("active applicants first, then concluded ones, de-duplicated, both reads scoped to the session branch", async () => {
    listApplicants.mockImplementation(async (_branch: string, filters: { operationalView?: string }) => ({
      items: filters.operationalView === "history"
        ? [item("closed-1", { operationalOutcome: "nicht_angetreten" }), item("both", { notAttended: true })]
        : [item("active-1"), item("both", { notAttended: true })],
    }));
    const result = await searchApplicantSuggestionsAction("  mül ");
    expect(result.success).toBe(true);
    expect(result.success && result.items.map((i) => i.applicantId)).toEqual(["active-1", "both", "closed-1"]);
    for (const call of listApplicants.mock.calls) expect(call[0]).toBe("Hannover");
    expect(listApplicants.mock.calls.map((c) => c[1].operationalView)).toEqual([undefined, "history"]);
    expect(listApplicants.mock.calls.every((c) => c[1].search === "mül")).toBe(true);
  });

  test("an invalid session and an empty query never reach the database; a failing read is a generic error", async () => {
    verifyOffice.mockResolvedValue({ valid: false });
    expect((await searchApplicantSuggestionsAction("x")).success).toBe(false);
    verifyOffice.mockResolvedValue({ valid: true, branch: "Hannover" });
    expect(await searchApplicantSuggestionsAction("   ")).toEqual({ success: true, items: [] });
    expect(listApplicants).not.toHaveBeenCalled();
    listApplicants.mockRejectedValue(new Error("db down"));
    expect((await searchApplicantSuggestionsAction("x")).success).toBe(false);
  });
});
