// Pure mapping of the Belehrungen dashboard RPC rows (shared by the Office and the Lohn service; no
// server-only import so unit tests can use it). Every mapper validates the closed vocabularies: a row that does
// not match is a loader failure, never silently dropped (a dropped row would read as "nothing to do").

import {
  BELEHRUNGEN_PAGE_SIZE,
  type BelehrungInvitationRow,
  type BelehrungInvitationState,
  type BelehrungOshProblemReason,
  type BelehrungOshProblemRow,
  type BelehrungSendStatus,
  type BelehrungWaitingReason,
  type BelehrungWaitingRow,
  type BelehrungenDashboardCounts,
  type OfficeBelehrungListItem,
  type OfficeBelehrungListResult,
  type OshLedgerStatus,
  type OshTraining,
} from "@/lib/office/belehrungen-types";

type SummaryRow = Record<string, number | string | null | undefined>;

function toCount(value: unknown): number {
  const n = Number(value);
  if (value == null || !Number.isFinite(n) || n < 0) throw new Error("invalid count");
  return n;
}

export function mapSummaryRows(data: unknown): BelehrungenDashboardCounts {
  const rows = data as SummaryRow[] | null;
  const row = Array.isArray(rows) && rows.length === 1 ? rows[0] : undefined;
  if (!row) throw new Error("unexpected summary shape");
  return {
    counts: {
      exportiert: toCount(row.count_exportiert),
      geschickt: toCount(row.count_geschickt),
      noch_offen: toCount(row.count_noch_offen),
      abgegeben: toCount(row.count_abgegeben),
    },
    monitor: {
      einladungen: toCount(row.count_einladungen),
      wartet_auf_mitarbeiter: toCount(row.count_wartet_auf_mitarbeiter),
      osh_fehler: toCount(row.count_osh_fehler),
    },
  };
}

type RawList = { items: Record<string, unknown>[]; total: number };

export function parseListRows(data: unknown): RawList {
  const rows = data as { items?: unknown; total_count?: unknown }[] | null;
  const row = Array.isArray(rows) && rows.length === 1 ? rows[0] : undefined;
  if (!row || !Array.isArray(row.items) || row.total_count == null) throw new Error("unexpected list shape");
  return { items: row.items as Record<string, unknown>[], total: toCount(row.total_count) };
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T {
  if (typeof value === "string" && (allowed as readonly string[]).includes(value)) return value as T;
  throw new Error("unexpected vocabulary value");
}

const str = (v: unknown): string => {
  if (typeof v !== "string" || v.length === 0) throw new Error("expected string");
  return v;
};
const strOrNull = (v: unknown): string | null => (typeof v === "string" ? v : null);

const TRAININGS = ["sicherheit", "folgebelehrung"] as const satisfies readonly OshTraining[];
const OSH_STATUSES = [
  "pending", "in_flight", "exported", "failed", "reconciliation_required", "manually_resolved",
] as const satisfies readonly OshLedgerStatus[];

const COMPLETION_STATUSES = [
  "pending", "in_flight", "exported", "blocked_employee", "blocked_identity", "failed", "reconciliation_required", "manually_resolved",
] as const;

export function mapClassicList(
  data: unknown,
  page: number,
  pageSize: number = BELEHRUNGEN_PAGE_SIZE,
): OfficeBelehrungListResult {
  const { items, total } = parseListRows(data);
  return {
    items: items.map((item) => ({
      applicantId: str(item.applicant_id),
      firstName: strOrNull(item.first_name),
      lastName: strOrNull(item.last_name),
      personalnummer: str(item.personalnummer),
      exportedAt: str(item.exported_at),
      cycleStatus: (item.cycle_status ?? null) as OfficeBelehrungListItem["cycleStatus"],
      invitedAt: strOrNull(item.invited_at),
      folgebelehrungCompletedAt: strOrNull(item.folgebelehrung_completed_at),
      sicherheitsbelehrungCompletedAt: strOrNull(item.sicherheitsbelehrung_completed_at),
      submittedAt: strOrNull(item.submitted_at),
      nextRenewalDueOn: strOrNull(item.next_renewal_due_on),
      isHistorical: item.is_historical !== false,
    })),
    totalCount: total,
    page,
    pageSize,
  };
}

export function mapInvitationList(data: unknown, page: number, pageSize: number = BELEHRUNGEN_PAGE_SIZE) {
  const { items, total } = parseListRows(data);
  const rows: BelehrungInvitationRow[] = items.map((item) => ({
    invitationId: str(item.invitation_id),
    applicantId: str(item.applicant_id),
    firstName: strOrNull(item.first_name),
    lastName: strOrNull(item.last_name),
    personalnummer: str(item.personalnummer),
    origin: oneOf(item.origin, ["manual", "automatic"] as const),
    invitationState: oneOf<BelehrungInvitationState>(item.invitation_state, ["pending", "sent", "failed", "revoked"]),
    attemptedAt: str(item.attempted_at),
    sentAt: strOrNull(item.sent_at),
    revokedAt: strOrNull(item.revoked_at),
    cycleNumber: toCount(item.cycle_number),
    sendKind: item.send_kind == null ? null : oneOf(item.send_kind, ["initial", "resend", "reminder"] as const),
    sendStatus:
      item.send_status == null
        ? null
        : oneOf<BelehrungSendStatus>(item.send_status, ["claimed", "sent", "failed", "unknown"]),
    sendResolved: item.send_resolved === true,
    errorCode: strOrNull(item.error_code),
  }));
  return { items: rows, totalCount: total, page, pageSize };
}

export function mapWaitingList(data: unknown, page: number, pageSize: number = BELEHRUNGEN_PAGE_SIZE) {
  const { items, total } = parseListRows(data);
  const rows: BelehrungWaitingRow[] = items.map((item) => {
    if (!Array.isArray(item.trainings)) throw new Error("expected trainings");
    return {
      applicantId: str(item.applicant_id),
      firstName: strOrNull(item.first_name),
      lastName: strOrNull(item.last_name),
      personalnummer: str(item.personalnummer),
      completedAt: strOrNull(item.completed_at),
      reason: oneOf<BelehrungWaitingReason>(item.reason, ["candidate_not_converted", "employee_not_resolved"]),
      trainings: (item.trainings as Record<string, unknown>[]).map((t) => ({
        training: oneOf(t.training, TRAININGS),
        status: oneOf(t.status, OSH_STATUSES),
        validFrom: str(t.valid_from),
        validTo: str(t.valid_to),
      })),
    };
  });
  return { items: rows, totalCount: total, page, pageSize };
}

export function mapOshProblemList(data: unknown, page: number, pageSize: number = BELEHRUNGEN_PAGE_SIZE) {
  const { items, total } = parseListRows(data);
  const rows: BelehrungOshProblemRow[] = items.map((item) => {
    const kind = oneOf(item.kind, ["osh", "completion"] as const);
    return {
    kind,
    exportId: str(item.export_id),
    applicantId: str(item.applicant_id),
    firstName: strOrNull(item.first_name),
    lastName: strOrNull(item.last_name),
    personalnummer: str(item.personalnummer),
    training: kind === "osh" ? oneOf(item.training, TRAININGS) : null,
    status: kind === "osh" ? oneOf(item.status, OSH_STATUSES) : oneOf(item.status, COMPLETION_STATUSES),
    reason: oneOf<BelehrungOshProblemReason>(item.reason, [
      "reconciliation_required", "mapping_missing", "mapping_invalid", "identity_changed", "blocked", "export_failed",
    ]),
    errorCode: strOrNull(item.error_code),
    attempts: toCount(item.attempts),
    identityMismatch: item.identity_mismatch === true,
    blockReason: strOrNull(item.block_reason),
    completedAt: strOrNull(item.completed_at),
    validFrom: kind === "osh" ? str(item.valid_from) : null,
    validTo: kind === "osh" ? str(item.valid_to) : null,
    };
  });
  return { items: rows, totalCount: total, page, pageSize };
}
