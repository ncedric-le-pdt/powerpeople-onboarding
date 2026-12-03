"use server";

import { z } from "zod";
import { verifyOfficeSession } from "@/lib/office/session";
import { retryOfficeCompletionGeneration, type CompletionRetryResult } from "@/lib/belehrungen/completion/service";
import { after } from "next/server";
import { retryOfficeCompletionExportRow } from "@/lib/zvoove/outbound/completion-export-rpc";
import { runCompletionExportJob } from "@/lib/zvoove/outbound/completion-export-service";
import { resolveBelehrungenSendMode } from "@/lib/belehrungen/config";
import { canResolveTransferErrors } from "@/lib/office/branch-context";
import { resolveBelehrungTransferError } from "@/lib/office/belehrung-transfer-resolution-service";
import {
  BELEHRUNGEN_BULK_MAX,
  INVITATION_OUTCOME_GROUP,
  INVITATION_OUTCOME_LABELS,
  formatCooldown,
  type BelehrungenSendMode,
  type InvitationKind,
  type InvitationOutcome,
  type InvitationTarget,
} from "@/lib/belehrungen/invitation-types";
import {
  attemptBelehrungInvitation,
  attemptBulkBelehrungInvitations,
  correctBelehrungInvitationEmail,
  getBelehrungInvitationTargets,
  resolveBelehrungUnknownSend,
  type InvitationAttemptResult,
} from "@/lib/office/belehrung-invitation-service";

const NOT_AUTHORIZED = "Diese Aktion ist nicht verfügbar. Bitte melden Sie sich erneut an.";
const GENERIC_ERROR = "Die Aktion konnte nicht ausgeführt werden. Bitte versuchen Sie es erneut.";

// Every id and key from the client is validated here, server-side, before
// it reaches a query. Authorization (session, branch, export evidence) is
// then re-enforced by the RPCs themselves.
const uuidSchema = z.uuid();
const applicantIdsSchema = z
  .array(uuidSchema)
  .min(1)
  .max(BELEHRUNGEN_BULK_MAX * 2);
const requestKeySchema = z.uuid();
const kindSchema = z.enum(["initial", "resend", "reminder"]);
const emailSchema = z
  .string()
  .trim()
  .min(1)
  .max(254)
  .email()
  .transform((value) => value.toLowerCase());

function dedupe(ids: string[]): string[] {
  return Array.from(new Set(ids.map((id) => id.toLowerCase())));
}

export type InvitationTargetsActionResult =
  | { success: true; mode: BelehrungenSendMode; targets: InvitationTarget[]; notFoundCount: number; max: number }
  | { success: false; error: string };

/** Review step: who would be invited, who is skipped and why. Read-only. */
export async function getInvitationTargetsAction(applicantIds: string[]): Promise<InvitationTargetsActionResult> {
  const session = await verifyOfficeSession();
  if (!session.valid) return { success: false, error: NOT_AUTHORIZED };

  const parsed = applicantIdsSchema.safeParse(applicantIds);
  if (!parsed.success) return { success: false, error: GENERIC_ERROR };
  const ids = dedupe(parsed.data);
  if (ids.length > BELEHRUNGEN_BULK_MAX) {
    return { success: false, error: `Es können höchstens ${BELEHRUNGEN_BULK_MAX} Mitarbeiter auf einmal eingeladen werden.` };
  }

  try {
    const targets = await getBelehrungInvitationTargets(ids, session.userId, session.branch);
    return {
      success: true,
      mode: resolveBelehrungenSendMode(),
      targets,
      notFoundCount: ids.length - targets.length,
      max: BELEHRUNGEN_BULK_MAX,
    };
  } catch {
    return { success: false, error: GENERIC_ERROR };
  }
}

export type InvitationRowResult = { applicantId: string; outcome: InvitationOutcome; message: string };

export type SendInvitationsActionResult =
  | {
      success: true;
      mode: BelehrungenSendMode;
      rows: InvitationRowResult[];
      summary: { successful: number; skipped: number; failed: number };
      preview?: { subject: string; text: string; recipientEmail: string };
    }
  | { success: false; error: string };

function messageFor(result: InvitationAttemptResult, outcomeLabel: string): string {
  if (result.outcome === "cooldown") {
    return `Wartezeit aktiv: Eine weitere E-Mail ist in ${formatCooldown(result.retryAfterSeconds ?? 60)} möglich.`;
  }
  return outcomeLabel;
}

/**
 * Single (initial / resend / reminder) or bulk (initial only) invitation.
 * `requestKey` is generated once per opened confirmation dialog, so a
 * double click, a retry or a replayed request can never create a second
 * invitation or email. Resend and reminder are single-employee only.
 */
export async function sendInvitationsAction(input: {
  applicantIds: string[];
  kind: InvitationKind;
  requestKey: string;
  /** Explicit confirmation of a first invitation to ONE historical (paper) employee. Ignored for a bulk. */
  historicalConfirmed?: boolean;
}): Promise<SendInvitationsActionResult> {
  const session = await verifyOfficeSession();
  if (!session.valid) return { success: false, error: NOT_AUTHORIZED };

  const ids = applicantIdsSchema.safeParse(input?.applicantIds);
  const kind = kindSchema.safeParse(input?.kind);
  const key = requestKeySchema.safeParse(input?.requestKey);
  if (!ids.success || !kind.success || !key.success) return { success: false, error: GENERIC_ERROR };

  const applicantIds = dedupe(ids.data);
  if (applicantIds.length > BELEHRUNGEN_BULK_MAX) {
    return { success: false, error: `Es können höchstens ${BELEHRUNGEN_BULK_MAX} Mitarbeiter auf einmal eingeladen werden.` };
  }
  if (kind.data !== "initial" && applicantIds.length !== 1) {
    return { success: false, error: GENERIC_ERROR };
  }

  const requestKeyBase = `${key.data}:${kind.data}`;
  let results: { applicantId: string; result: InvitationAttemptResult }[];
  try {
    if (kind.data === "initial" && applicantIds.length > 1) {
      results = await attemptBulkBelehrungInvitations({
        applicantIds,
        bulkRequestKey: requestKeyBase,
        officeUserId: session.userId,
        officeBranch: session.branch,
      });
    } else {
      results = [
        {
          applicantId: applicantIds[0],
          result: await attemptBelehrungInvitation({
            applicantId: applicantIds[0],
            kind: kind.data,
            requestKey: `${requestKeyBase}:${applicantIds[0]}`,
            officeUserId: session.userId,
            officeBranch: session.branch,
            historicalConfirmed: kind.data === "initial" && input?.historicalConfirmed === true,
          }),
        },
      ];
    }
  } catch {
    return { success: false, error: GENERIC_ERROR };
  }

  const rows: InvitationRowResult[] = results.map(({ applicantId, result }) => ({
    applicantId,
    outcome: result.outcome,
    message: messageFor(result, INVITATION_OUTCOME_LABELS[result.outcome]),
  }));
  const summary = { successful: 0, skipped: 0, failed: 0 };
  for (const row of rows) {
    const group = INVITATION_OUTCOME_GROUP[row.outcome];
    if (group === "success") summary.successful += 1;
    else if (group === "skipped") summary.skipped += 1;
    else summary.failed += 1;
  }

  return {
    success: true,
    mode: resolveBelehrungenSendMode(),
    rows,
    summary,
    preview: results.length === 1 ? results[0].result.preview : undefined,
  };
}

export type CorrectInvitationEmailActionResult = { success: true; message: string } | { success: false; error: string };

export async function correctInvitationEmailAction(
  applicantId: string,
  newEmail: string,
): Promise<CorrectInvitationEmailActionResult> {
  const session = await verifyOfficeSession();
  if (!session.valid) return { success: false, error: NOT_AUTHORIZED };

  const id = uuidSchema.safeParse(applicantId);
  if (!id.success) return { success: false, error: GENERIC_ERROR };
  const email = emailSchema.safeParse(newEmail);
  if (!email.success) return { success: false, error: "Bitte geben Sie eine gültige E-Mail-Adresse ein." };

  const result = await correctBelehrungInvitationEmail({
    applicantId: id.data,
    newEmail: email.data,
    officeUserId: session.userId,
    officeBranch: session.branch,
  });

  switch (result.outcome) {
    case "corrected":
      return {
        success: true,
        message: result.invitationRevoked
          ? "Die Einladungs-E-Mail wurde korrigiert. Der bisherige Einladungslink wurde widerrufen – bitte senden Sie die Einladung neu."
          : "Die Einladungs-E-Mail wurde korrigiert.",
      };
    case "unchanged":
      return { success: true, message: "Die Einladungs-E-Mail ist bereits diese Adresse." };
    case "in_flight":
      return { success: false, error: "Gerade läuft ein Versand. Bitte versuchen Sie es in einigen Minuten erneut." };
    case "invalid_email":
      return { success: false, error: "Bitte geben Sie eine gültige E-Mail-Adresse ein." };
    case "not_found":
      return { success: false, error: NOT_AUTHORIZED };
    default:
      return { success: false, error: GENERIC_ERROR };
  }
}

const resolutionSchema = z.enum(["delivered", "not_delivered"]);

export type ResolveUnknownSendActionResult = { success: true; message: string } | { success: false; error: string };

/**
 * Explicit Office resolution of an invitation email whose delivery is
 * unknown. Records the decision (audit event, who/when); sends nothing and
 * never retries.
 */
export async function resolveUnknownSendAction(input: {
  applicantId: string;
  sendId: string;
  resolution: "delivered" | "not_delivered";
}): Promise<ResolveUnknownSendActionResult> {
  const session = await verifyOfficeSession();
  if (!session.valid) return { success: false, error: NOT_AUTHORIZED };

  const applicantId = uuidSchema.safeParse(input?.applicantId);
  const sendId = uuidSchema.safeParse(input?.sendId);
  const resolution = resolutionSchema.safeParse(input?.resolution);
  if (!applicantId.success || !sendId.success || !resolution.success) return { success: false, error: GENERIC_ERROR };

  const outcome = await resolveBelehrungUnknownSend({
    applicantId: applicantId.data,
    sendId: sendId.data,
    resolution: resolution.data,
    officeUserId: session.userId,
    officeBranch: session.branch,
  });

  switch (outcome) {
    case "delivered":
      return { success: true, message: "Als zugestellt bestätigt. Der Mitarbeiter gilt jetzt als „Geschickt“." };
    case "link_revoked":
      return {
        success: true,
        message: "Als zugestellt bestätigt. Der Einladungslink war bereits widerrufen – bitte senden Sie die Einladung neu.",
      };
    case "not_delivered":
      return { success: true, message: "Als nicht zugestellt bestätigt. Sie können die Einladung erneut senden." };
    case "not_unknown":
      return { success: false, error: "Dieser Versand wurde bereits bearbeitet." };
    case "not_found":
      return { success: false, error: NOT_AUTHORIZED };
    default:
      return { success: false, error: GENERIC_ERROR };
  }
}

/**
 * Office retry for the Belehrungen completion PDF (pending / failed / interrupted generation).
 * Session and branch come from the verified Office session; generation is idempotent and
 * lease-fenced, so this can neither create a second document nor regenerate a finalized one.
 */
export async function retryBelehrungCompletionAction(applicantId: string): Promise<CompletionRetryResult> {
  const session = await verifyOfficeSession();
  if (!session.valid) return { success: false, error: NOT_AUTHORIZED };

  const parsed = uuidSchema.safeParse(applicantId);
  if (!parsed.success) return { success: false, error: GENERIC_ERROR };

  return retryOfficeCompletionGeneration(parsed.data, session.branch);
}

/**
 * Office retry of the zvoove transfer of the Belehrungsnachweis. Only a technical failure or a failed identity
 * check can be re-queued (decided in the database, branch-checked there). It does not bypass anything: the
 * worker repeats the full identity verification, the authoritative completion identity check and the remote
 * duplicate check, and an uncertain earlier upload is never re-sent.
 */
export async function retryBelehrungCompletionExportAction(applicantId: string): Promise<{ success: true } | { success: false; error: string }> {
  const session = await verifyOfficeSession();
  if (!session.valid) return { success: false, error: NOT_AUTHORIZED };

  const parsed = uuidSchema.safeParse(applicantId);
  if (!parsed.success) return { success: false, error: GENERIC_ERROR };

  const result = await retryOfficeCompletionExportRow(parsed.data, session.branch);
  if (result === "error") return { success: false, error: GENERIC_ERROR };
  if (result === "not_retryable") return { success: false, error: "Für diesen Status ist keine erneute Übertragung möglich." };
  try {
    after(async () => {
      await runCompletionExportJob({ limit: 3, budgetMs: 170_000 }).catch(() => undefined);
    });
  } catch {
    // The durable export job picks the row up.
  }
  return { success: true };
}

const ADMIN_ONLY = "Diese Aktion ist Administratoren vorbehalten.";
const resolveInputSchema = z.object({
  kind: z.enum(["osh", "completion"]),
  exportId: z.uuid(),
  reason: z.string().trim().min(1).max(500),
});

export type ResolveTransferErrorActionResult = { success: true; message: string } | { success: false; error: string };

/**
 * "Erledigt" on one Übertragungsfehler. Administrators only. Role, user and branch come ONLY from the verified
 * session; the database re-checks the role and that the record belongs to the selected branch.
 */
export async function resolveBelehrungTransferErrorAction(input: {
  kind: string;
  exportId: string;
  reason: string;
}): Promise<ResolveTransferErrorActionResult> {
  const session = await verifyOfficeSession();
  if (!session.valid) return { success: false, error: NOT_AUTHORIZED };
  if (!canResolveTransferErrors(session.role)) return { success: false, error: ADMIN_ONLY };
  const parsed = resolveInputSchema.safeParse(input);
  if (!parsed.success) {
    return { success: false, error: "Bitte geben Sie einen Grund für die Erledigung an (höchstens 500 Zeichen)." };
  }
  const result = await resolveBelehrungTransferError({
    ...parsed.data,
    userId: session.userId,
    branch: session.branch,
  });
  switch (result) {
    case "resolved":
      return { success: true, message: "Der Übertragungsfehler wurde als erledigt markiert." };
    case "not_resolvable":
      return {
        success: false,
        error: "Dieser Übertragungsfehler kann nicht mehr als erledigt markiert werden (bereits erledigt, übertragen oder in Arbeit).",
      };
    case "not_found":
      return { success: false, error: "Dieser Eintrag wurde nicht gefunden." };
    case "forbidden":
      return { success: false, error: ADMIN_ONLY };
    case "invalid":
      return { success: false, error: "Bitte geben Sie einen Grund für die Erledigung an (höchstens 500 Zeichen)." };
    default:
      return { success: false, error: GENERIC_ERROR };
  }
}
