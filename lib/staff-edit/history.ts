import {
  formatCurrentEmploymentTypeLabel,
  formatDetailCurrentStatusLabel,
  formatGenderLabel,
  formatGermanDateOnly,
  formatInsuranceStatusLabel,
  formatInsuranceTypeLabel,
  formatMaritalStatusLabel,
  formatSecondaryEmploymentTypeLabel,
  NOT_SPECIFIED_LABEL,
} from "@/lib/office/applicant-detail-labels";
import type { OfficeApplicantCurrentStatus } from "@/lib/office/applicants-list-service";
import { staffFieldLabel, type StaffRole } from "@/lib/staff-edit/field-registry";

/** The role recorded with a change: the portal, or "admin" for an Administrator account. */
export type StaffHistoryRole = StaffRole | "admin";

export type RawHistoryField = {
  field_key: string;
  previous_value: unknown;
  new_value: unknown;
  redaction: "none" | "masked_last4" | "changed_only";
};

export type RawHistoryEvent = {
  event_id: string;
  created_at: string;
  actor_name: string;
  actor_role: StaffHistoryRole;
  fields: RawHistoryField[];
};

/** What the Änderungsverlauf dialog renders: German labels and display strings only. */
export type StaffHistoryEvent = {
  id: string;
  createdAt: string;
  actorName: string;
  actorRole: StaffHistoryRole;
  actorRoleLabel: string;
  fields: Array<{ label: string; previous: string | null; next: string | null; changedOnly: boolean }>;
};

export const STAFF_ROLE_LABELS: Record<StaffHistoryRole, string> = {
  office: "Office",
  lohn: "Lohn",
  admin: "Administrator",
};

function displayValueFor(key: string, value: unknown): string {
  if (value === null || value === undefined) return NOT_SPECIFIED_LABEL;
  if (typeof value === "boolean") return value ? "Ja" : "Nein";
  const text = String(value);
  switch (key) {
    case "current_status":
      return formatDetailCurrentStatusLabel(text as OfficeApplicantCurrentStatus);
    case "current_employment_type":
      return formatCurrentEmploymentTypeLabel(text);
    case "secondary_employment_type":
      return formatSecondaryEmploymentTypeLabel(text);
    case "insurance_type":
      return formatInsuranceTypeLabel(text);
    case "insurance_status":
      return formatInsuranceStatusLabel(text);
    case "gender":
      return formatGenderLabel(text);
    case "marital_status":
      return formatMaritalStatusLabel(text);
    case "date_of_birth":
    case "desired_start_date":
    case "prior_agency_from":
    case "prior_agency_to":
    case "residence_permit_valid_until":
    case "work_permit_valid_until":
      return formatGermanDateOnly(text);
    case "short_term_employment_days":
      return `${text} ${text === "1" ? "Tag" : "Tage"}`;
    default:
      return text;
  }
}

export function formatHistoryEvent(event: RawHistoryEvent): StaffHistoryEvent {
  return {
    id: event.event_id,
    createdAt: event.created_at,
    actorName: event.actor_name,
    actorRole: event.actor_role,
    actorRoleLabel: STAFF_ROLE_LABELS[event.actor_role],
    fields: event.fields.map((f) => {
      if (f.redaction === "changed_only") {
        return { label: staffFieldLabel(f.field_key), previous: null, next: null, changedOnly: true };
      }
      return {
        label: staffFieldLabel(f.field_key),
        previous: displayValueFor(f.field_key, f.previous_value),
        next: displayValueFor(f.field_key, f.new_value),
        changedOnly: false,
      };
    }),
  };
}
