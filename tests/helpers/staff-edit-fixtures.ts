import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import type { TestApplicantTracker } from "./test-data";
import {
  completeEuApplicantProfile,
  completeNonEuApplicantProfile,
  createSyntheticApplicant,
} from "./applicant-fixtures";
import { expectRpcSuccess } from "./rpc";

export type StaffRole = "office" | "lohn";

export type StaffUpdateResult = {
  outcome: "saved" | "no_change" | "conflict" | "blocked";
  block_reason: string | null;
  event_id: string | null;
  changed_fields: string[] | null;
  version: string | null;
};

export type EditState = {
  can_edit: boolean;
  block_reason: string | null;
  version: string;
  last_completed_at: string | null;
  lohn_changed_after_completion: boolean;
};

export function personalnummer(): string {
  return `${Math.floor(1_000_000_000 + Math.random() * 8_999_999_999)}`;
}

/**
 * A submitted applicant (status 'submitted', workflow 'new') built through
 * the real wizard RPCs. `link` adds a Zvoove link so export claims can be
 * acquired. EU applicants have no permit data; non-EU applicants (Kamerun)
 * carry both permit dates.
 */
export async function createSubmittedApplicant(
  client: SupabaseClient,
  tracker: TestApplicantTracker,
  options: { eu?: boolean; link?: boolean } = {},
): Promise<string> {
  const { applicantId } = await createSyntheticApplicant(client);
  tracker.track(applicantId);

  if (options.eu === false) {
    await completeNonEuApplicantProfile(
      client,
      applicantId,
      { residencePermitValidUntil: "2030-01-01", workPermitValidUntil: "2030-02-02" },
      { employmentV2: true },
    );
  } else {
    await completeEuApplicantProfile(client, applicantId, { employmentV2: true });
  }

  expectRpcSuccess(
    await client.rpc("submit_applicant_onboarding", {
      p_applicant_id: applicantId,
      p_information_correct: true,
      p_privacy_notice_acknowledged: true,
      p_document_authenticity_confirmed: false,
      p_privacy_notice_version: "test-v1",
    }),
  );

  if (options.link !== false) {
    expectRpcSuccess(
      await client.rpc("zvoove_create_link", {
        p_applicant_id: applicantId,
        p_personalnummer: personalnummer(),
        p_resource_type: "candidate",
        p_zvoove_resource_id: "300000001",
        p_zvoove_office_id: 100,
      }),
    );
  }
  return applicantId;
}

export async function markExportReady(client: SupabaseClient, applicantId: string, officeUserId: string) {
  expectRpcSuccess(
    await client.rpc("office_transition_applicant_workflow", {
      p_applicant_id: applicantId,
      p_target_status: "export_ready",
      p_office_user_id: officeUserId,
      p_office_branch: "Mannheim",
    }),
  );
}

/** Acquires the single export claim (full or documents_only) and returns its token. */
export async function acquireClaim(
  client: SupabaseClient,
  applicantId: string,
  officeUserId: string,
  scope: "full" | "documents_only" = "full",
): Promise<string> {
  const rows = expectRpcSuccess(
    await client.rpc("zvoove_export_acquire_claim", {
      p_applicant_id: applicantId,
      p_office_branch: "Mannheim",
      p_office_user_id: officeUserId,
      p_scope: scope,
    }),
  ) as Array<{ export_claim_token: string }>;
  if (rows.length !== 1) throw new Error("expected exactly one export claim");
  return rows[0].export_claim_token;
}

export async function finalizeClaim(client: SupabaseClient, token: string, status: string, errorCode?: string) {
  expectRpcSuccess(
    await client.rpc("zvoove_export_finalize_attempt", {
      p_claim_token: token,
      p_status: status,
      p_error_code: errorCode ?? null,
    }),
  );
}

/** export_ready + a finalized full attempt with the given status (default: a successful export). */
export async function exportApplicant(
  client: SupabaseClient,
  applicantId: string,
  officeUserId: string,
  status: "success" | "already_current" | "partial_success" = "success",
): Promise<void> {
  await markExportReady(client, applicantId, officeUserId);
  const token = await acquireClaim(client, applicantId, officeUserId);
  await finalizeClaim(client, token, status);
}

export async function getEditState(
  client: SupabaseClient,
  actorUserId: string,
  role: StaffRole,
  applicantId: string,
): Promise<EditState> {
  const rows = expectRpcSuccess(
    await client.rpc("staff_get_applicant_edit_state", {
      p_actor_user_id: actorUserId,
      p_actor_role: role,
      p_applicant_id: applicantId,
    }),
  ) as EditState[];
  return rows[0];
}

export type StaffUpdateArgs = {
  actorUserId: string;
  role: StaffRole;
  applicantId: string;
  section: string;
  values: Record<string, unknown>;
  version: string;
};

export function staffUpdateParams(args: StaffUpdateArgs) {
  return {
    p_actor_user_id: args.actorUserId,
    p_actor_role: args.role,
    p_applicant_id: args.applicantId,
    p_section: args.section,
    p_values: args.values,
    p_expected_version: args.version,
  };
}

/** Raw call: returns the PostgREST result so callers can assert both errors and rows. */
export async function callStaffUpdate(client: SupabaseClient, args: StaffUpdateArgs) {
  return client.rpc("staff_update_applicant_profile", staffUpdateParams(args));
}

/**
 * Convenience: reads the current version, applies `overrides` on top of the
 * section's current values and saves. Returns the single result row.
 */
export async function saveSection(
  client: SupabaseClient,
  actor: { userId: string; role: StaffRole },
  applicantId: string,
  section: keyof typeof SECTION_KEYS,
  overrides: Record<string, unknown>,
  pool: Pool,
): Promise<StaffUpdateResult> {
  const state = await getEditState(client, actor.userId, actor.role, applicantId);
  const current = await currentSectionValues(pool, applicantId, section);
  const rows = expectRpcSuccess(
    await callStaffUpdate(client, {
      actorUserId: actor.userId,
      role: actor.role,
      applicantId,
      section,
      values: { ...current, ...overrides },
      version: state.version,
    }),
  ) as StaffUpdateResult[];
  return rows[0];
}

export const SECTION_KEYS = {
  personal: [
    "salutation", "first_name", "last_name", "date_of_birth", "place_of_birth",
    "country_of_birth", "gender", "marital_status",
  ],
  address: ["street", "house_number", "address_addition", "postal_code", "city", "country", "contact_phone"],
  employment: [
    "current_status", "other_current_status", "desired_start_date", "has_secondary_employment",
    "secondary_employment_type", "secondary_employment_other", "secondary_employer_name",
    "apprenticeship_company_name", "current_employer_name", "current_employment_type",
    "had_temp_agency_employment_18m", "prior_agency_employer_name", "prior_agency_from", "prior_agency_to",
    "prior_agency_client_name", "had_short_term_employment_this_year", "short_term_employment_days",
  ],
  bank: ["account_holder", "iban"],
  tax: ["tax_id", "tax_id_provided_to_other_employer"],
  insurance: ["social_security_number", "insurance_type", "insurance_status", "provider_name"],
  residence: ["residence_permit_valid_until", "work_permit_valid_until"],
} as const;

/** The stored values of one section, as a payload (dates as ISO strings). */
export async function currentSectionValues(
  pool: Pool,
  applicantId: string,
  section: keyof typeof SECTION_KEYS,
): Promise<Record<string, unknown>> {
  const columns = SECTION_KEYS[section]
    .map((key) =>
      /_(date|from|to|until)$/.test(key) || key === "date_of_birth" ? `to_char(${key}, 'YYYY-MM-DD') as ${key}` : key,
    )
    .join(", ");
  const result = await pool.query(`select ${columns} from public.applicant_profiles where applicant_id = $1`, [
    applicantId,
  ]);
  return result.rows[0] as Record<string, unknown>;
}

export async function listChanges(
  client: SupabaseClient,
  actorUserId: string,
  role: StaffRole,
  applicantId: string,
) {
  return expectRpcSuccess(
    await client.rpc("staff_list_applicant_changes", {
      p_actor_user_id: actorUserId,
      p_actor_role: role,
      p_applicant_id: applicantId,
    }),
  ) as Array<{
    event_id: string;
    created_at: string;
    actor_name: string;
    actor_role: StaffRole;
    fields: Array<{ field_key: string; previous_value: unknown; new_value: unknown; redaction: string }>;
  }>;
}

export async function countEvents(pool: Pool, applicantId: string): Promise<number> {
  const result = await pool.query(
    "select count(*)::int as n from public.applicant_change_events where applicant_id = $1",
    [applicantId],
  );
  return result.rows[0].n as number;
}
