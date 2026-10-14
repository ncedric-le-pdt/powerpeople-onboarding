import { createHash } from "node:crypto";
import {
  FORM_CATALOG_2026_10_26_V2,
  FORM_VERSION_2026_10_26_V2,
  type CatalogField,
  type CatalogRule,
} from "@/lib/onboarding/form-catalog";
import { catalogSha256 } from "@/lib/onboarding/form-catalog-hash";
import type { StoredSubmissionEvidence } from "@/lib/receipt/snapshot";

// A TypeScript mirror of the database snapshot builder, only for renderer unit tests that must
// not need a database. The integration tests render snapshots built by the real database function.
// Output shape: "submission-snapshot/1".

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export const FIXTURE_SUBMISSION_ID = "11111111-2222-4333-8444-555555555555";
export const FIXTURE_APPLICANT_ID = "99999999-8888-4777-8666-555555555555";

function ruleHolds(rule: CatalogRule | undefined, values: Record<string, unknown>): boolean {
  if (!rule) return true;
  if ("all" in rule) return rule.all.every((item) => ruleHolds(item, values));
  if ("any" in rule) return rule.any.some((item) => ruleHolds(item, values));
  const actual = values[rule.field];
  if ("eq" in rule) return actual !== undefined && actual === rule.eq;
  if ("in" in rule) return actual !== undefined && rule.in.includes(actual as string);
  return (actual !== undefined) === rule.answered;
}

function defaultValue(field: CatalogField): unknown {
  switch (field.type) {
    case "text":
      return `Wert ${field.id}`;
    case "date":
      return "1990-05-17";
    case "timestamp":
      return "2026-10-01T10:00:00.000000Z";
    case "boolean":
      return false;
    case "integer":
      return 5;
    case "enum":
      return field.options?.[0]?.value ?? "";
  }
}

export type SnapshotFixtureOptions = {
  /** field id -> value; `null` leaves the field unanswered. */
  values?: Record<string, unknown>;
  evidenceLevel?: "confirmed" | "legacy_unconfirmed";
  hasDocuments?: boolean;
  submittedAt?: string;
  access?: Json;
  /** Applied last, for building malformed / unusual snapshots. */
  mutate?: (snapshot: Json) => void;
};

export function buildSnapshotFixture(options: SnapshotFixtureOptions = {}): Json {
  const catalog = FORM_CATALOG_2026_10_26_V2;
  const submittedAt = options.submittedAt ?? "2026-10-14T08:30:15.123456Z";
  const overrides = options.values ?? {};
  const values: Record<string, unknown> = {};
  const hasDocuments = options.hasDocuments ?? true;
  let total = 0;
  let applicable = 0;

  const sections = catalog.sections.map((section) => {
    const fields = section.fields.map((field) => {
      total += 1;
      const base: Json = { id: field.id, label: field.label };
      if (!ruleHolds(field.applies_when, values)) {
        return { ...base, status: "not_applicable", applies_when: field.applies_when ?? null };
      }
      applicable += 1;
      const hasOverride = Object.prototype.hasOwnProperty.call(overrides, field.id);
      const raw = hasOverride ? overrides[field.id] : defaultValue(field);
      if (raw === null || raw === undefined) {
        return {
          ...base,
          status: "not_answered",
          ...(field.empty_label ? { empty_label: field.empty_label } : {}),
          required: field.required ?? false,
        };
      }
      values[field.id] = raw;
      const out: Json = {
        ...base,
        status: field.kind === "derived" ? "derived" : "answered",
        value: raw,
        required: field.required ?? false,
      };
      if (field.type === "enum") {
        const option = [...(field.options ?? []), ...(field.legacy_options ?? [])].find((o) => o.value === raw);
        out.value_label = option?.label ?? null;
        out.value_offered = (field.options ?? []).some((o) => o.value === raw);
      } else if (typeof raw === "boolean") {
        out.value_label = raw ? "Ja" : "Nein";
      }
      if (field.sensitivity) out.sensitivity = field.sensitivity;
      if (field.group) out.group = field.group;
      return out;
    });
    return {
      id: section.id,
      title: section.title,
      groups: (section.groups ?? []).map((group) => ({ id: group.id, heading: group.heading })),
      fields,
      ...(section.intro ? { intro: section.intro } : {}),
    };
  });

  const snapshot: Json = {
    schema: "submission-snapshot/1",
    form_version: FORM_VERSION_2026_10_26_V2,
    catalog_sha256: catalogSha256(catalog),
    submitted_at: submittedAt,
    applicant_ref: FIXTURE_APPLICANT_ID,
    context: { berlin_date: "2026-10-14", year: 2026, prior_agency_window_start: "14.04.2025" },
    privacy_notice: {
      version: catalog.privacy_notice.version,
      catalog_version: catalog.privacy_notice.version,
      consistent_with_catalog: true,
      document_path: catalog.privacy_notice.document_path,
      document_sha256: catalog.privacy_notice.document_sha256,
    },
    sections,
    documents: {
      as_of_submission: hasDocuments
        ? [
            {
              document_id: "d0000000-0000-4000-8000-000000000001",
              document_type: "residence_permit",
              label: "Aufenthaltstitel",
              side: "front",
              original_filename: "aufenthaltstitel-vorderseite.pdf",
              mime_type: "application/pdf",
              file_size: 204800,
              status: "uploaded",
              uploaded_at: "2026-10-13T17:00:00.000000Z",
            },
          ]
        : [],
      outstanding: [{ document_type: "work_permit", label: "Arbeitserlaubnis", is_required: true }],
    },
    declarations: catalog.declarations.map((declaration) => {
      const presented = declaration.presented_when === "always" || hasDocuments;
      return {
        id: declaration.id,
        group_heading: declaration.group_heading ?? null,
        group_help: declaration.group_help ?? null,
        wording_plain: declaration.wording_plain,
        wording_segments: declaration.wording_segments,
        presented,
        status: presented ? "confirmed" : "not_presented",
        answer: presented ? true : null,
        confirmed_at: presented ? submittedAt : null,
      };
    }),
    access: options.access ?? {
      origin: { status: "recorded", method: "self_start", basis: "inferred_shape", at: "2026-10-12T09:00:00.000000Z" },
      first_session: { status: "recorded", method: "self_start", basis: "inferred_shape", at: "2026-10-12T09:00:00.000000Z" },
      submission_session: {
        status: "recorded",
        method: "recovery_link",
        basis: "inferred_residual",
        established_at: "2026-10-13T16:00:00.000000Z",
        linked_to_submission_by: "resume_token_match",
      },
      sessions_established: 2,
    },
    identity_assurance: { level: "none", statement: catalog.evidence_statements.identity_assurance },
    network: { status: "not_collected", reason: "policy_pending" },
    capture: {
      evidence_level: options.evidenceLevel ?? "confirmed",
      catalog_confirmed_by_caller: (options.evidenceLevel ?? "confirmed") === "confirmed",
      fields_total: total,
      fields_applicable: applicable,
    },
  };
  options.mutate?.(snapshot);
  return snapshot;
}

export function toStoredEvidence(snapshot: Json, submissionId = FIXTURE_SUBMISSION_ID): StoredSubmissionEvidence {
  const snapshotCanonical = JSON.stringify(snapshot);
  return {
    submissionId,
    submittedAt: snapshot.submitted_at,
    formVersion: snapshot.form_version,
    evidenceLevel: snapshot.capture.evidence_level,
    snapshotCanonical,
    snapshotSha256: createHash("sha256").update(snapshotCanonical, "utf8").digest("hex"),
  };
}
