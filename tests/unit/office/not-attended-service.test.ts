import { beforeEach, describe, expect, test, vi } from "vitest";
import { loadNotAttendedStates } from "@/lib/office/not-attended-service";

vi.mock("server-only", () => ({}));

const { fromMock } = vi.hoisted(() => ({ fromMock: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ from: fromMock }) }));

function mockTables(suppressedIds: string[], startedIds: string[], error: { code: string } | null = null) {
  fromMock.mockImplementation((table: string) => {
    const rows =
      table === "applicant_onboarding_suppressions"
        ? suppressedIds.map((id) => ({ applicant_id: id }))
        : startedIds.map((id) => ({ id }));
    const result = Promise.resolve({ data: error ? null : rows, error: table === "applicants" ? error : null });
    const chain: Record<string, unknown> = {
      select: () => chain,
      in: () => chain,
      not: () => chain,
      then: result.then.bind(result),
    };
    return chain;
  });
}

beforeEach(() => fromMock.mockReset());

describe("loadNotAttendedStates", () => {
  test("started, unsubmitted, unmarked: the action is offered", async () => {
    mockTables([], ["a"]);
    const states = await loadNotAttendedStates(new Map([["a", "in_progress"]]));
    expect(states.get("a")).toEqual({ notAttended: false, canMarkNotAttended: true });
  });

  test("never started onboarding: no action", async () => {
    mockTables([], []);
    const states = await loadNotAttendedStates(new Map([["a", "in_progress"]]));
    expect(states.get("a")).toEqual({ notAttended: false, canMarkNotAttended: false });
  });

  test("marked: shown as Nicht angetreten, action gone", async () => {
    mockTables(["a"], ["a"]);
    const states = await loadNotAttendedStates(new Map([["a", "in_progress"]]));
    expect(states.get("a")).toEqual({ notAttended: true, canMarkNotAttended: false });
  });

  test("submitted always wins, even with a stale mark: no action, not 'nicht angetreten'", async () => {
    mockTables(["s"], ["s"]);
    const states = await loadNotAttendedStates(new Map([["s", "submitted"]]));
    expect(states.get("s")).toEqual({ notAttended: false, canMarkNotAttended: false });
  });

  test("a failed lookup throws instead of pretending nobody is marked", async () => {
    mockTables([], [], { code: "XX000" });
    await expect(loadNotAttendedStates(new Map([["a", "in_progress"]]))).rejects.toThrow();
  });
});
