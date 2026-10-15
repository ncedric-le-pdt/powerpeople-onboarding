import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { CURRENT_FORM_CATALOG, ONBOARDING_FORM_VERSION } from "@/lib/onboarding/form-catalog";
import { catalogSha256 } from "@/lib/onboarding/form-catalog-hash";
import { PRIVACY_NOTICE_VERSION } from "@/lib/config/onboarding-legal";
import {
  createSyntheticApplicant,
  saveValidAdditionalInfo,
  saveValidAddress,
  saveValidBankDetails,
  saveValidEmploymentV2,
  saveValidPersonalData,
  uploadDocumentOfTypeForTest,
} from "./applicant-fixtures";
import { expectRpcSuccess } from "./rpc";
import { setApplicantWorkflowExportedForTest } from "./database";
import type { TestApplicantTracker } from "./test-data";

export type SubmittedApplicant = {
  applicantId: string;
  email: string;
  resumeTokenId: string;
  documentIds: string[];
};

export type SubmitOptions = {
  /** "legacy" calls the five-argument RPC like the already-deployed application (legacy_unconfirmed). */
  evidence?: "confirmed" | "legacy";
  /** Document types uploaded before submission (an EU applicant needs none). */
  documents?: string[];
  personal?: Parameters<typeof saveValidPersonalData>[2];
  bank?: Parameters<typeof saveValidBankDetails>[2];
  addressAddition?: string | null;
  /** Extra / replacement arguments for the strict (v2) RPC, e.g. another catalog or network evidence. */
  v2Overrides?: Record<string, unknown>;
};

/** A synthetic applicant that completed every step and submitted, through the real RPCs only. */
export async function createSubmittedApplicant(
  client: SupabaseClient,
  tracker: TestApplicantTracker,
  options: SubmitOptions = {},
): Promise<SubmittedApplicant> {
  const created = await createSyntheticApplicant(client);
  tracker.track(created.applicantId);
  const id = created.applicantId;

  expectRpcSuccess(await saveValidPersonalData(client, id, { nationality: "Deutschland", ...(options.personal ?? {}) }));
  expectRpcSuccess(await saveValidAddress(client, id, { addressAddition: options.addressAddition ?? null }));
  expectRpcSuccess(await saveValidEmploymentV2(client, id, { desiredStartDate: "2027-01-01" }));
  expectRpcSuccess(await saveValidBankDetails(client, id, options.bank ?? {}));
  expectRpcSuccess(await saveValidAdditionalInfo(client, id));
  expectRpcSuccess(await client.rpc("seed_applicant_document_requirements", { p_applicant_id: id }));

  const documentIds: string[] = [];
  for (const documentType of options.documents ?? []) {
    documentIds.push(await uploadDocumentOfTypeForTest(client, id, documentType, tracker));
  }
  const hasDocuments = documentIds.length > 0;

  const declarations = {
    p_applicant_id: id,
    p_information_correct: true,
    p_privacy_notice_acknowledged: true,
    p_document_authenticity_confirmed: hasDocuments,
    p_privacy_notice_version: PRIVACY_NOTICE_VERSION,
  };

  if (options.evidence === "legacy") {
    expectRpcSuccess(await client.rpc("submit_applicant_onboarding", declarations));
  } else {
    expectRpcSuccess(
      await client.rpc("submit_applicant_onboarding_v2", {
        ...declarations,
        p_form_version: ONBOARDING_FORM_VERSION,
        p_catalog_sha256: catalogSha256(CURRENT_FORM_CATALOG),
        p_session_resume_token_id: created.resumeTokenId,
        ...(options.v2Overrides ?? {}),
      }),
    );
  }

  return { applicantId: id, email: created.email, resumeTokenId: created.resumeTokenId, documentIds };
}

/** Makes the applicant a Lohn work item (workflow status 'exported'), like an Office export would. */
export async function markExportedForLohn(pool: Pool, applicantId: string): Promise<void> {
  await setApplicantWorkflowExportedForTest(pool, applicantId);
}

/** A documents_only export claim for an exported, linked applicant (what the export phase runs under). */
export async function acquireDocumentsOnlyClaim(
  client: SupabaseClient,
  applicantId: string,
  officeUserId: string,
  branch = "Mannheim",
): Promise<string> {
  const rows = expectRpcSuccess(
    await client.rpc("zvoove_export_acquire_claim", {
      p_applicant_id: applicantId,
      p_office_branch: branch,
      p_office_user_id: officeUserId,
      p_scope: "documents_only",
    }),
  ) as Array<{ export_claim_token: string }>;
  return rows[0].export_claim_token;
}

/** Deletes everything that blocks removing an applicant who has receipt export evidence. */
export async function deleteReceiptExportEvidence(pool: Pool, applicantIds: string[]): Promise<void> {
  if (applicantIds.length === 0) return;
  await pool.query(
    `delete from public.applicant_zvoove_document_exports
      where submission_receipt_id in (select id from public.submission_receipts where applicant_id = any($1::uuid[]))`,
    [applicantIds],
  );
}
