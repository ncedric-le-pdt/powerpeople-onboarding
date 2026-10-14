import { beforeEach, describe, expect, test, vi } from "vitest";
import { loadNotAttendedStates } from "@/lib/office/not-attended-service";

vi.mock("server-only", () => ({}));

const { rpcMock } = vi.hoisted(() => ({ rpcMock: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ rpc: rpcMock }) }));

function mockRows(rows: { applicant_id: string; started: boolean; suppressed: boolean }[]) {
  rpcMock.mockResolvedValue({ data: rows, error: null });
}

beforeEach(() => rpcMock.mockReset());

describe("loadNotAttendedStates", () => {
  test("started, unsubmitted, unmarked: the action is offered", async () => {
    mockRows([{ applicant_id: "a", started: true, suppressed: false }]);
    const states = await loadNotAttendedStates(new Map([["a", "in_progress"]]));
    expect(states.get("a")).toEqual({ notAttended: false, canMarkNotAttended: true });
  });

  test("never started onboarding: no action", async () => {
    mockRows([{ applicant_id: "a", started: false, suppressed: false }]);
    const states = await loadNotAttendedStates(new Map([["a", "in_progress"]]));
    expect(states.get("a")).toEqual({ notAttended: false, canMarkNotAttended: false });
  });

  test("marked: shown as Nicht angetreten, action gone", async () => {
    mockRows([{ applicant_id: "a", started: true, suppressed: true }]);
    const states = await loadNotAttendedStates(new Map([["a", "in_progress"]]));
    expect(states.get("a")).toEqual({ notAttended: true, canMarkNotAttended: false });
  });

  test("submitted always wins, even with a stale mark: no action, not 'nicht angetreten'", async () => {
    mockRows([{ applicant_id: "s", started: true, suppressed: true }]);
    const states = await loadNotAttendedStates(new Map([["s", "submitted"]]));
    expect(states.get("s")).toEqual({ notAttended: false, canMarkNotAttended: false });
  });

  test("a failed lookup throws instead of pretending nobody is marked", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { code: "XX000" } });
    await expect(loadNotAttendedStates(new Map([["a", "in_progress"]]))).rejects.toThrow();
  });
});
