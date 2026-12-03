import { describe, expect, test } from "vitest";
import {
  mapClassicList,
  mapInvitationList,
  mapOshProblemList,
  mapSummaryRows,
  mapWaitingList,
  parseListRows,
} from "@/lib/belehrungen/dashboard-mapping";

const SUMMARY = {
  count_exportiert: "3", count_geschickt: 1, count_noch_offen: 0, count_abgegeben: "2",
  count_einladungen: "9", count_wartet_auf_mitarbeiter: 4, count_osh_fehler: "5",
};

describe("mapSummaryRows", () => {
  test("maps bigint strings and splits cards from monitoring counts", () => {
    expect(mapSummaryRows([SUMMARY])).toEqual({
      counts: { exportiert: 3, geschickt: 1, noch_offen: 0, abgegeben: 2 },
      monitor: { einladungen: 9, wartet_auf_mitarbeiter: 4, osh_fehler: 5 },
    });
  });

  test.each([
    ["null", null],
    ["no row", []],
    ["two rows", [SUMMARY, SUMMARY]],
    ["a missing count", [{ ...SUMMARY, count_osh_fehler: undefined }]],
    ["a negative count", [{ ...SUMMARY, count_einladungen: -1 }]],
    ["a non-numeric count", [{ ...SUMMARY, count_geschickt: "many" }]],
  ])("rejects %s instead of reporting zeros", (_label, data) => {
    expect(() => mapSummaryRows(data)).toThrow();
  });
});

describe("parseListRows", () => {
  test("requires exactly one row with items and a total", () => {
    expect(parseListRows([{ items: [], total_count: "0" }])).toEqual({ items: [], total: 0 });
    expect(() => parseListRows([])).toThrow();
    expect(() => parseListRows([{ items: null, total_count: 1 }])).toThrow();
    expect(() => parseListRows([{ items: [] }])).toThrow();
  });
});

describe("mapInvitationList", () => {
  const item = {
    invitation_id: "i1", applicant_id: "a1", first_name: "Erika", last_name: "Muster", personalnummer: "1",
    origin: "automatic", invitation_state: "sent", attempted_at: "2026-11-20T10:00:00Z", sent_at: "2026-11-20T10:00:01Z",
    revoked_at: null, cycle_number: 1, send_kind: "initial", send_status: "sent", send_resolved: true, error_code: null,
  };

  test("maps to camelCase", () => {
    const result = mapInvitationList([{ items: [item], total_count: 1 }], 1);
    expect(result.items[0]).toMatchObject({
      invitationId: "i1", origin: "automatic", invitationState: "sent", sendKind: "initial", sendStatus: "sent",
      sendResolved: true, errorCode: null, cycleNumber: 1,
    });
  });

  test("a send-less invitation maps to null send fields", () => {
    const result = mapInvitationList([{ items: [{ ...item, send_kind: null, send_status: null, send_resolved: false }], total_count: 1 }], 1);
    expect(result.items[0]).toMatchObject({ sendKind: null, sendStatus: null, sendResolved: false });
  });

  test.each([
    ["origin", { origin: "robot" }],
    ["invitation_state", { invitation_state: "delivered" }],
    ["send_status", { send_status: "delivered" }],
  ])("an unknown %s value fails the whole load rather than dropping the row", (_k, patch) => {
    expect(() => mapInvitationList([{ items: [{ ...item, ...patch }], total_count: 1 }], 1)).toThrow();
  });
});

describe("mapWaitingList", () => {
  const item = {
    applicant_id: "a1", first_name: null, last_name: "Muster", personalnummer: "1", completed_at: "2026-11-19T09:00:00Z",
    reason: "employee_not_resolved",
    trainings: [{ training: "sicherheit", status: "pending", valid_from: "2026-11-18", valid_to: "2027-11-18" }],
  };

  test("maps trainings", () => {
    const result = mapWaitingList([{ items: [item], total_count: 1 }], 2, 10);
    expect(result).toMatchObject({ page: 2, pageSize: 10, totalCount: 1 });
    expect(result.items[0].trainings).toEqual([
      { training: "sicherheit", status: "pending", validFrom: "2026-11-18", validTo: "2027-11-18" },
    ]);
  });

  test.each([
    ["reason", { reason: "whatever" }],
    ["trainings", { trainings: null }],
    ["training name", { trainings: [{ training: "other", status: "pending", valid_from: "a", valid_to: "b" }] }],
  ])("rejects an invalid %s", (_k, patch) => {
    expect(() => mapWaitingList([{ items: [{ ...item, ...patch }], total_count: 1 }], 1)).toThrow();
  });
});

describe("mapOshProblemList", () => {
  const item = {
    kind: "osh", export_id: "e1", applicant_id: "a1", first_name: "E", last_name: "M", personalnummer: "1", training: "folgebelehrung",
    status: "failed", reason: "identity_changed", error_code: "post_http_404", attempts: 2, identity_mismatch: true,
    completed_at: null, valid_from: "2026-11-19", valid_to: "2027-11-19",
  };

  test("maps a record", () => {
    expect(mapOshProblemList([{ items: [item], total_count: "1" }], 1).items[0]).toMatchObject({
      exportId: "e1", training: "folgebelehrung", reason: "identity_changed", identityMismatch: true,
      errorCode: "post_http_404", attempts: 2, completedAt: null,
    });
  });

  test("passes the Package 3 block reason through; absent means not blocked; unknown values are kept, not rejected", () => {
    const row = (patch: object) => mapOshProblemList([{ items: [{ ...item, ...patch }], total_count: 1 }], 1).items[0];
    expect(row({ block_reason: "identity_unverified" }).blockReason).toBe("identity_unverified");
    expect(row({}).blockReason).toBeNull();
    expect(row({ block_reason: null }).blockReason).toBeNull();
    expect(row({ block_reason: "future_reason" }).blockReason).toBe("future_reason");
  });

  test("accepts the 'blocked' reason", () => {
    const rows = mapOshProblemList([{ items: [{ ...item, reason: "blocked", block_reason: "identity_mismatch" }], total_count: 1 }], 1);
    expect(rows.items[0]).toMatchObject({ reason: "blocked", blockReason: "identity_mismatch" });
  });

  test.each([
    ["reason", { reason: "identity_link_missing" }],
    ["status", { status: "done" }],
    ["training", { training: "x" }],
  ])("rejects an unknown %s", (_k, patch) => {
    expect(() => mapOshProblemList([{ items: [{ ...item, ...patch }], total_count: 1 }], 1)).toThrow();
  });
});

describe("mapClassicList", () => {
  test("keeps is_historical true unless the database says false", () => {
    const base = { applicant_id: "a", personalnummer: "1", exported_at: "2026-11-01T00:00:00Z" };
    const result = mapClassicList([{ items: [base, { ...base, applicant_id: "b", is_historical: false }], total_count: 2 }], 1);
    expect(result.items.map((i) => i.isHistorical)).toEqual([true, false]);
  });
});

describe("mapOshProblemList: completion-document rows", () => {
  const completion = {
    kind: "completion", export_id: "c1", applicant_id: "a1", first_name: "E", last_name: "M", personalnummer: "1",
    training: null, status: "blocked_identity", reason: "blocked", error_code: null, attempts: 1, identity_mismatch: false,
    block_reason: "identity_mismatch", completed_at: "2026-11-19T10:00:00Z", valid_from: null, valid_to: null,
  };

  test("maps a completion row: no training, no validity period, ledger status kept", () => {
    expect(mapOshProblemList([{ items: [completion], total_count: 1 }], 1).items[0]).toMatchObject({
      kind: "completion", exportId: "c1", training: null, validFrom: null, validTo: null, status: "blocked_identity", reason: "blocked",
    });
  });

  test("rejects a missing or unknown kind, and an OSH status on a completion row's wrong ledger", () => {
    expect(() => mapOshProblemList([{ items: [{ ...completion, kind: undefined }], total_count: 1 }], 1)).toThrow();
    expect(() => mapOshProblemList([{ items: [{ ...completion, kind: "other" }], total_count: 1 }], 1)).toThrow();
    expect(() => mapOshProblemList([{ items: [{ ...completion, status: "done" }], total_count: 1 }], 1)).toThrow();
    // an OSH row cannot carry a completion-only status
    expect(() => mapOshProblemList([{ items: [{ ...completion, kind: "osh", training: "sicherheit", status: "blocked_identity", valid_from: "2026-11-19", valid_to: "2027-11-19" }], total_count: 1 }], 1)).toThrow();
  });
});
