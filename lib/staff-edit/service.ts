import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { identifyBankFromIban } from "@/lib/bank/directory";
import { toIdentificationRpcParams } from "@/lib/bank/resolve";
import { berlinToday, berlinYear } from "@/lib/utils/berlin-date";
import {
  STAFF_SECTION_FIELDS,
  isStaffSection,
  staffFieldLabel,
  touchesZvooveField,
  type StaffRole,
  type StaffSection,
} from "@/lib/staff-edit/field-registry";
import {
  toFormValues,
  validateStaffSection,
  type StaffFormValues,
} from "@/lib/staff-edit/section-schemas";
import { STAFF_CONFLICT_MESSAGE } from "@/lib/staff-edit/messages";
import { formatHistoryEvent, type RawHistoryEvent, type StaffHistoryEvent } from "@/lib/staff-edit/history";

// Server-side orchestration of staff Bearbeiten. The actor is ALWAYS the
// verified session user of the calling Server Action (never a browser
// value); the database independently re-verifies it against office_users /
// lohn_users, resolves the branch and decides editability. Nothing in this
// module logs a field value.

export type StaffActor = { userId: string; role: StaffRole };

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const GENERIC_STAFF_ERROR = "Die Aktion konnte nicht ausgeführt werden. Bitte versuchen Sie es erneut.";

const BLOCK_MESSAGES: Record<string, string> = {
  exported_locked: "Bearbeitung nicht mehr möglich – bereits an Zvoove übertragen.",
  export_in_progress: "Bearbeitung derzeit nicht möglich – Übertragung zu Zvoove läuft.",
  export_claim_stale:
    "Bearbeitung derzeit nicht möglich – eine Übertragung zu Zvoove wurde nicht abgeschlossen. Bitte den Export prüfen.",
  handover_anomaly: "Bearbeitung nicht möglich – der Übertragungsstatus ist nicht eindeutig. Bitte prüfen.",
  not_submitted: "Bearbeitung ist erst möglich, nachdem die Bewerber:in ihre Angaben abgesendet hat.",
  suppressed: "Bearbeitung nicht möglich – das Onboarding ist als nicht erforderlich markiert.",
  not_exported: "Bearbeitung ist erst nach der Übertragung zu Zvoove möglich.",
};

export function staffBlockMessage(reason: string | null): string | null {
  if (reason === null) return null;
  return BLOCK_MESSAGES[reason] ?? "Bearbeitung derzeit nicht möglich.";
}

function isValidUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

function logFailure(operation: string, error: { code?: string }): void {
  // Codes only: never a message, hint or value.
  console.error(`staff edit: ${operation} failed`, { code: error.code ?? "UNKNOWN" });
}

// -----------------------------------------------------------------------
// Edit state (page-level: banner, Bearbeiten availability, Erledigt hint)
// -----------------------------------------------------------------------
export type StaffEditState = {
  canEdit: boolean;
  blockReason: string | null;
  blockMessage: string | null;
  /** Lohn only: a Lohn correction is newer than the latest Erledigt. */
  lohnChangedAfterCompletion: boolean;
};

type EditStateRow = {
  can_edit: boolean;
  block_reason: string | null;
  lohn_changed_after_completion: boolean;
};

/** null = the applicant is not (or no longer) in this actor's population. */
export async function getStaffEditState(actor: StaffActor, applicantId: string): Promise<StaffEditState | null> {
  if (!isValidUuid(applicantId) || !isValidUuid(actor.userId)) return null;

  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("staff_get_applicant_edit_state", {
    p_actor_user_id: actor.userId,
    p_actor_role: actor.role,
    p_applicant_id: applicantId,
  });

  if (error) {
    if (error.code === "P0002" || error.code === "42501") return null;
    logFailure("staff_get_applicant_edit_state", error);
    throw new Error("staff edit state lookup failed");
  }

  const row = (data as EditStateRow[] | null)?.[0];
  if (!row) return null;
  return {
    canEdit: row.can_edit,
    blockReason: row.block_reason,
    blockMessage: staffBlockMessage(row.block_reason),
    lohnChangedAfterCompletion: row.lohn_changed_after_completion,
  };
}

// -----------------------------------------------------------------------
// Load one section (on Bearbeiten click)
// -----------------------------------------------------------------------
export type StaffLoadSectionResult =
  | {
      status: "ok";
      values: StaffFormValues;
      version: string;
      /** Berlin date context the employment rules/messages need. */
      dateContext: { today: string; year: number };
    }
  | { status: "blocked"; message: string }
  | { status: "error"; message: string };

export async function loadStaffSection(
  actor: StaffActor,
  applicantId: string,
  section: string,
): Promise<StaffLoadSectionResult> {
  if (!isValidUuid(applicantId) || !isValidUuid(actor.userId) || !isStaffSection(section)) {
    return { status: "error", message: GENERIC_STAFF_ERROR };
  }

  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("staff_get_applicant_section", {
    p_actor_user_id: actor.userId,
    p_actor_role: actor.role,
    p_applicant_id: applicantId,
    p_section: section,
  });

  if (error) {
    if (error.code !== "P0002" && error.code !== "42501") logFailure("staff_get_applicant_section", error);
    return { status: "error", message: GENERIC_STAFF_ERROR };
  }

  const row = (data as Array<{
    can_edit: boolean;
    block_reason: string | null;
    version: string;
    values: Record<string, unknown> | null;
  }> | null)?.[0];
  if (!row) return { status: "error", message: GENERIC_STAFF_ERROR };

  if (!row.can_edit || !row.values) {
    return { status: "blocked", message: staffBlockMessage(row.block_reason) ?? GENERIC_STAFF_ERROR };
  }

  return {
    status: "ok",
    values: toFormValues(STAFF_SECTION_FIELDS[section], row.values),
    version: row.version,
    dateContext: { today: berlinToday(), year: berlinYear() },
  };
}

// -----------------------------------------------------------------------
// Save one section
// -----------------------------------------------------------------------
export type StaffSaveSectionResult =
  | {
      success: true;
      outcome: "saved" | "no_change";
      changedLabels: string[];
      /** Lohn changed a field Zvoove holds too: remind the user to align it manually. */
      zvooveReminder: boolean;
    }
  | { success: false; kind: "validation"; fieldErrors: Record<string, string> }
  | { success: false; kind: "conflict"; message: string }
  | { success: false; kind: "blocked"; message: string }
  | { success: false; kind: "error"; message: string };

// SQL validation hints are "<db column>:<code>" (never a value). They map to
// the form field of the same column.
const GENERIC_INVALID = "Bitte überprüfen Sie diese Angabe.";

function fieldErrorsFromHint(section: StaffSection, hint: string | null | undefined): Record<string, string> {
  const column = (hint ?? "").split(":")[0];
  const fields = STAFF_SECTION_FIELDS[section];
  if (column === "prior_agency_period") {
    return { priorAgencyFrom: GENERIC_INVALID, priorAgencyTo: GENERIC_INVALID };
  }
  const match = fields.find((f) => f.key === column);
  return match ? { [match.formKey]: GENERIC_INVALID } : { _form: GENERIC_INVALID };
}

export async function saveStaffSection(
  actor: StaffActor,
  applicantId: string,
  section: string,
  input: unknown,
  version: string,
): Promise<StaffSaveSectionResult> {
  if (
    !isValidUuid(applicantId) ||
    !isValidUuid(actor.userId) ||
    !isStaffSection(section) ||
    typeof version !== "string" ||
    version === "" ||
    typeof input !== "object" ||
    input === null ||
    Array.isArray(input)
  ) {
    return { success: false, kind: "error", message: GENERIC_STAFF_ERROR };
  }

  const supabase = createAdminClient();

  // Stored values, for the "unchanged historical value" tolerance only. The
  // database compares against the locked row again.
  const loaded = await loadStaffSection(actor, applicantId, section);
  if (loaded.status === "blocked") return { success: false, kind: "blocked", message: loaded.message };
  if (loaded.status !== "ok") return { success: false, kind: "error", message: GENERIC_STAFF_ERROR };

  const validation = validateStaffSection(
    section,
    input as StaffFormValues,
    loaded.values,
    loaded.dateContext,
  );
  if (!validation.ok) return { success: false, kind: "validation", fieldErrors: validation.fieldErrors };

  const { data, error } = await supabase.rpc("staff_update_applicant_profile", {
    p_actor_user_id: actor.userId,
    p_actor_role: actor.role,
    p_applicant_id: applicantId,
    p_section: section,
    p_values: validation.values,
    p_expected_version: version,
  });

  if (error) {
    if (error.code === "P0004") {
      return { success: false, kind: "validation", fieldErrors: fieldErrorsFromHint(section, error.hint) };
    }
    if (error.code !== "P0002" && error.code !== "42501") logFailure("staff_update_applicant_profile", error);
    return { success: false, kind: "error", message: GENERIC_STAFF_ERROR };
  }

  const row = (data as Array<{
    outcome: "saved" | "no_change" | "conflict" | "blocked";
    block_reason: string | null;
    changed_fields: string[] | null;
  }> | null)?.[0];
  if (!row) return { success: false, kind: "error", message: GENERIC_STAFF_ERROR };

  if (row.outcome === "conflict") return { success: false, kind: "conflict", message: STAFF_CONFLICT_MESSAGE };
  if (row.outcome === "blocked") {
    return {
      success: false,
      kind: "blocked",
      message: staffBlockMessage(row.block_reason) ?? GENERIC_STAFF_ERROR,
    };
  }

  const changedKeys = row.changed_fields ?? [];

  // BANK-02: a saved IBAN correction re-identifies the bank. The correction
  // above was authorized and audited by staff_update_applicant_profile exactly
  // as before (Office before the export, Lohn after it); this only stores the
  // bank that belongs to the new IBAN. The database has already cleared any
  // identification of the old IBAN in the same statement, so a failure here
  // can leave "not identified", never a stale bank.
  if (section === "bank" && row.outcome === "saved" && changedKeys.includes("iban")) {
    await persistBankIdentification(supabase, applicantId, validation.values.iban);
  }

  return {
    success: true,
    outcome: row.outcome,
    changedLabels: changedKeys.map(staffFieldLabel),
    // Only a Lohn correction needs the manual-alignment reminder: Office
    // edits happen before the export, which transfers the corrected data.
    zvooveReminder: actor.role === "lohn" && row.outcome === "saved" && touchesZvooveField(changedKeys),
  };
}

async function persistBankIdentification(
  supabase: ReturnType<typeof createAdminClient>,
  applicantId: string,
  iban: unknown,
): Promise<void> {
  if (typeof iban !== "string") return;
  const identification = identifyBankFromIban(iban);
  if (!identification) return;

  const { error } = await supabase.rpc("set_bank_identification", {
    p_applicant_id: applicantId,
    ...toIdentificationRpcParams(identification),
  });
  if (error) logFailure("set_bank_identification", error);
}

// -----------------------------------------------------------------------
// Änderungsverlauf
// -----------------------------------------------------------------------
export async function listStaffChanges(actor: StaffActor, applicantId: string): Promise<StaffHistoryEvent[]> {
  if (!isValidUuid(applicantId) || !isValidUuid(actor.userId)) {
    throw new Error("invalid staff history request");
  }

  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("staff_list_applicant_changes", {
    p_actor_user_id: actor.userId,
    p_actor_role: actor.role,
    p_applicant_id: applicantId,
  });

  if (error) {
    logFailure("staff_list_applicant_changes", error);
    throw new Error("staff change history lookup failed");
  }

  return ((data as RawHistoryEvent[] | null) ?? []).map(formatHistoryEvent);
}
