import "server-only";
import { randomUUID } from "crypto";
import { createAdminClient } from "@/lib/supabase/admin";
import { toPublicStorageUrl } from "@/lib/supabase/urls";
import { loadPersonalDataDraft } from "@/lib/applicants/profile-service";
import { generateBelehrungPdf } from "@/lib/belehrungen/generate-belehrung-pdf";
import { getCurrentTemplateVersion } from "@/lib/belehrungen/templates";
import { BelehrungGenerationError, type BelehrungType } from "@/lib/belehrungen/types";

// Ticket 3: connects the pure, server-only Ticket 2 generator to a real
// applicant. Generation-only in the sense Ticket 1/2 already scoped —
// no email, no send/return workflow, no signature. See the Review page
// for the one UI entry point into this module.

const GENERIC_ERROR_MESSAGE =
  "Bei der Verarbeitung Ihrer Anfrage ist ein Fehler aufgetreten. Bitte versuchen Sie es später erneut.";

const BUCKET = "applicant-documents";
// Matches DOWNLOAD_URL_EXPIRY_SECONDS in document-service.ts — no more
// specific precedent exists for this kind of short-lived applicant-
// facing download link, so the same value is reused rather than
// inventing a new one.
const SIGNED_URL_EXPIRY_SECONDS = 300;

/** Status-only, deliberately never a signed URL — see loadBelehrungStatus vs. generateOrGetBelehrung below. */
export type BelehrungDisplayState = {
  belehrungType: BelehrungType;
  status: "not_generated" | "generated";
  generatedAt: string | null;
};

export type BelehrungStatusResult = { success: true; state: BelehrungDisplayState } | { success: false; error: string };

/** Always carries a fresh signedUrl on success — this is the one result shape a signed URL is ever minted into. */
export type BelehrungGenerateResult =
  | { success: true; state: BelehrungDisplayState; signedUrl: string }
  | { success: false; error: string };

function notGenerated(type: BelehrungType): BelehrungDisplayState {
  return { belehrungType: type, status: "not_generated", generatedAt: null };
}

function storageErrorCode(error: { statusCode?: string; name?: string } | null): string {
  return error?.statusCode ?? error?.name ?? "UNKNOWN";
}

/**
 * Mirrors create_applicant_belehrung's own v_storage_path formula
 * exactly (supabase/migrations/20260907190000_belehrung_generation_rpc.sql)
 * — the RPC recomputes this independently from the same two inputs
 * rather than trusting a caller-supplied path (so a bug here can never
 * make the DB point at an attacker-chosen location); this helper must
 * stay byte-for-byte identical to that SQL formula, since the service
 * uploads to this path *before* the RPC ever runs (see createNewIssuance).
 */
function buildBelehrungStoragePath(applicantId: string, belehrungId: string): string {
  return `applicants/${applicantId}/belehrungen/${belehrungId}.pdf`;
}

/** Server's own current date, YYYY-MM-DD, UTC — never client-supplied. */
function todayIsoDate(): string {
  const now = new Date();
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, "0");
  const d = String(now.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/**
 * Mints a fresh, short-lived signed URL for an existing Storage object.
 * Called on-demand only — never during a page render — per the "no
 * persisted/pre-minted signed URLs" rule this module follows throughout.
 */
async function mintSignedUrl(storagePath: string): Promise<string | null> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.storage
    .from(BUCKET)
    .createSignedUrl(storagePath, SIGNED_URL_EXPIRY_SECONDS, { download: true });
  if (error || !data) {
    console.error("Failed to create a Belehrung signed URL", { code: storageErrorCode(error) });
    return null;
  }
  return toPublicStorageUrl(data.signedUrl);
}

type IssuanceRow = { generatedStoragePath: string; generatedAt: string };

/**
 * Every possible outcome of looking up one applicant/type/version/name
 * identity, kept distinct rather than collapsed to a boolean or null —
 * see the module-level comment on lookupIssuance for why each one
 * matters. `reusable`/`expired` both mean "a real, valid historical row
 * was found"; only `reusable` means "safe to hand back to the
 * applicant right now."
 */
type IssuanceLookupResult =
  | { kind: "reusable"; row: IssuanceRow }
  | { kind: "expired" }
  | { kind: "none" }
  | { kind: "artifact_missing" }
  | { kind: "lookup_error" };

/**
 * Looks up the most recent issuance matching (applicant, type, current
 * template version, current source name) — optionally narrowed to one
 * exact instruction_date (used only by createNewIssuance's own
 * conflict-recovery path below, to re-select the specific row a
 * concurrent winner just created).
 *
 * Deliberately returns a typed result rather than null/undefined for
 * "nothing to reuse" — collapsing "no matching row", "the DB lookup
 * itself failed", "a matching row exists but its Storage object is
 * gone", and "expired" into one falsy value was flagged in review as a
 * real bug source: callers must be able to refuse to generate when the
 * reason is a transient failure or a lost artifact, and only generate
 * when the reason is a genuine, healthy absence or expiry — see
 * generateOrGetBelehrung's own handling of each kind below.
 *
 * Expiry is checked in application code (comparing valid_until, a
 * generated column, against today) rather than folded into the SQL
 * WHERE clause — the one extra row read costs nothing here and lets
 * the "expired" outcome be reported distinctly rather than silently
 * looking identical to "none" to every caller.
 */
async function lookupIssuance(
  applicantId: string,
  type: BelehrungType,
  templateVersion: string,
  firstName: string,
  lastName: string,
  exactInstructionDate?: string,
): Promise<IssuanceLookupResult> {
  const supabase = createAdminClient();
  let query = supabase
    .from("applicant_belehrungen")
    .select("generated_storage_path, generated_at, valid_until")
    .eq("applicant_id", applicantId)
    .eq("belehrung_type", type)
    .eq("template_version", templateVersion)
    .eq("source_first_name", firstName)
    .eq("source_last_name", lastName);
  if (exactInstructionDate !== undefined) {
    query = query.eq("instruction_date", exactInstructionDate);
  }

  const { data, error } = await query.order("generated_at", { ascending: false }).limit(1).maybeSingle();
  if (error) {
    console.error("Failed to look up existing Belehrung issuance", { code: error.code ?? "UNKNOWN" });
    return { kind: "lookup_error" };
  }
  if (!data) {
    return { kind: "none" };
  }
  if (data.valid_until < todayIsoDate()) {
    return { kind: "expired" };
  }

  const { data: info, error: infoError } = await supabase.storage.from(BUCKET).info(data.generated_storage_path);
  if (infoError || !info) {
    return { kind: "artifact_missing" };
  }

  return { kind: "reusable", row: { generatedStoragePath: data.generated_storage_path, generatedAt: data.generated_at } };
}

/**
 * Generates a brand-new issuance: PDF in memory (Ticket 2) -> uploaded
 * to private Storage -> only then recorded via create_applicant_belehrung.
 * Upload-before-insert is deliberate and required: a DB write failure
 * after a successful upload leaves at worst an orphaned (harmless,
 * unreferenced-by-any-row, private-bucket) Storage object — compensated
 * for below on a best-effort basis — never the reverse, which would
 * leave a "successful-looking" DB row pointing at a PDF that was never
 * actually written.
 *
 * Concurrency: applicant_belehrungen has a database-enforced unique
 * identity on (applicant_id, belehrung_type, template_version,
 * source_first_name, source_last_name, instruction_date) — see the
 * migration. Two concurrent calls that both found "nothing reusable"
 * can both reach this function and both upload successfully (to their
 * own distinct, randomly-generated paths), but only one INSERT can
 * ever win; the loser's INSERT fails with 23505. That is treated here
 * as an ordinary, expected outcome — not an error — see the dedicated
 * branch below: the loser's own orphaned upload is removed, the
 * winner's row is re-selected and verified, and a signed URL for the
 * *winner's* object is returned as success.
 */
async function createNewIssuance(
  applicantId: string,
  type: BelehrungType,
  firstName: string,
  lastName: string,
): Promise<BelehrungGenerateResult> {
  const templateVersion = getCurrentTemplateVersion(type);
  const instructionDate = todayIsoDate();

  let generated;
  try {
    generated = await generateBelehrungPdf({ type, templateVersion, firstName, lastName, instructionDate });
  } catch (err) {
    console.error("Belehrung generation failed", {
      reason: err instanceof BelehrungGenerationError ? err.reason : "UNKNOWN",
    });
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const belehrungId = randomUUID();
  const storagePath = buildBelehrungStoragePath(applicantId, belehrungId);
  const supabase = createAdminClient();

  const { error: uploadError } = await supabase.storage.from(BUCKET).upload(storagePath, generated.pdfBytes, {
    contentType: "application/pdf",
    upsert: false,
  });
  if (uploadError) {
    console.error("Belehrung Storage upload failed", { code: storageErrorCode(uploadError) });
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const { data: rpcData, error: rpcError } = await supabase.rpc("create_applicant_belehrung", {
    p_id: belehrungId,
    p_applicant_id: applicantId,
    p_belehrung_type: type,
    p_template_version: templateVersion,
    p_instruction_date: instructionDate,
    p_generated_file_sha256: generated.sha256,
    p_source_first_name: firstName,
    p_source_last_name: lastName,
  });

  if (rpcError?.code === "23505") {
    // Ordinary concurrency collision, not a failure: a concurrent request
    // already won the exact same (applicant, type, version, name, date)
    // identity. Our own upload is now an orphan — remove it (best effort;
    // its failure must never block returning the winner's own valid PDF
    // to this caller) — then hand back the winner's document as success.
    const { error: removeError } = await supabase.storage.from(BUCKET).remove([storagePath]);
    if (removeError) {
      console.error("Failed to remove losing Storage object after a concurrency collision", {
        code: storageErrorCode(removeError),
      });
    }

    const winner = await lookupIssuance(applicantId, type, templateVersion, firstName, lastName, instructionDate);
    if (winner.kind === "reusable") {
      const signedUrl = await mintSignedUrl(winner.row.generatedStoragePath);
      if (signedUrl) {
        return {
          success: true,
          state: { belehrungType: type, status: "generated", generatedAt: winner.row.generatedAt },
          signedUrl,
        };
      }
    }
    // The winner should always be found and healthy immediately after our
    // own conflict — anything else here is genuinely unexpected. Fail
    // generically rather than ever attempting a second write for this
    // exact identity+date (which would only collide again).
    console.error("Belehrung concurrency-conflict recovery did not find a healthy winning issuance", {
      winnerKind: winner.kind,
    });
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  if (rpcError || !rpcData || !rpcData[0]) {
    console.error("Belehrung issuance record failed after a successful upload — removing the orphaned object", {
      code: rpcError?.code ?? "UNKNOWN",
    });
    const { error: removeError } = await supabase.storage.from(BUCKET).remove([storagePath]);
    if (removeError) {
      console.error("Failed to remove orphaned Belehrung Storage object", {
        code: storageErrorCode(removeError),
      });
    }
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const signedUrl = await mintSignedUrl(storagePath);
  if (!signedUrl) {
    // The issuance row is genuinely valid at this point (upload and DB
    // insert both succeeded) — this is a URL-mint failure only, not a
    // failed generation, so no compensation/rollback here. A later call
    // will find this same row via lookupIssuance and mint a fresh URL.
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  return {
    success: true,
    state: { belehrungType: type, status: "generated", generatedAt: rpcData[0].generated_at },
    signedUrl,
  };
}

/**
 * Read-only status check for initial page render — never generates,
 * and never mints a signed URL (URLs are minted only on an explicit
 * applicant action — see generateOrGetBelehrung). A lookup failure of
 * any kind (transient DB/Storage error, or a matching-but-artifact-
 * missing row) degrades to "not generated" for display purposes only;
 * that graceful degradation is deliberately NOT extended to the
 * generation decision itself — see generateOrGetBelehrung, which
 * treats those same outcomes as a hard refusal instead.
 */
export async function loadBelehrungStatus(applicantId: string, type: BelehrungType): Promise<BelehrungStatusResult> {
  const profile = await loadPersonalDataDraft(applicantId);
  if (!profile) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }
  if (!profile.firstName || !profile.lastName) {
    return { success: true, state: notGenerated(type) };
  }

  const templateVersion = getCurrentTemplateVersion(type);
  const lookup = await lookupIssuance(applicantId, type, templateVersion, profile.firstName, profile.lastName);

  if (lookup.kind === "reusable") {
    return { success: true, state: { belehrungType: type, status: "generated", generatedAt: lookup.row.generatedAt } };
  }
  return { success: true, state: notGenerated(type) };
}

/**
 * The one entry point both the "Erstellen" and "PDF öffnen /
 * herunterladen" buttons call (see belehrung-section.tsx) — both are
 * "give me a valid, fresh link to my current Belehrung, generating
 * only if genuinely necessary" from this function's point of view.
 * Reuses a matching, unexpired, verified-present existing issuance
 * when one exists; otherwise generates, uploads, and records a brand
 * new one. Never overwrites, replaces, or deletes any prior issuance —
 * a changed name, an expired issuance, or a template-version change
 * always results in an additional row, never a mutation of an
 * existing one.
 *
 * Fail-closed generation decision: `artifact_missing` (a historical row
 * whose Storage object is gone — an integrity incident, not an absence)
 * and `lookup_error` (a transient DB/Storage failure) both refuse to
 * generate rather than silently creating a same-identity duplicate or
 * masking a real problem — see lookupIssuance's own comment.
 */
export async function generateOrGetBelehrung(applicantId: string, type: BelehrungType): Promise<BelehrungGenerateResult> {
  const profile = await loadPersonalDataDraft(applicantId);
  if (!profile || !profile.firstName || !profile.lastName) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const templateVersion = getCurrentTemplateVersion(type);
  const lookup = await lookupIssuance(applicantId, type, templateVersion, profile.firstName, profile.lastName);

  if (lookup.kind === "reusable") {
    const signedUrl = await mintSignedUrl(lookup.row.generatedStoragePath);
    if (!signedUrl) {
      return { success: false, error: GENERIC_ERROR_MESSAGE };
    }
    return {
      success: true,
      state: { belehrungType: type, status: "generated", generatedAt: lookup.row.generatedAt },
      signedUrl,
    };
  }

  if (lookup.kind === "artifact_missing" || lookup.kind === "lookup_error") {
    console.error("Belehrung generation refused — reuse check did not resolve to a safe, known state", {
      kind: lookup.kind,
    });
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  // lookup.kind is "none" or "expired" — both are a genuine, healthy
  // absence of a currently-reusable issuance; safe to generate.
  return createNewIssuance(applicantId, type, profile.firstName, profile.lastName);
}
