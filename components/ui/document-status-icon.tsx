import { Circle, CircleCheck, CircleDot, CircleX } from "lucide-react";
import { clsx } from "clsx";

/**
 * The full document_status_enum vocabulary (supabase/migrations/
 * 20260724140000_create_applicant_onboarding_schema.sql +
 * 20260803131104_document_status_pending_upload.sql), duplicated here
 * as a local structural type rather than imported — this module is used
 * from both client components (document-upload-row.tsx, review-form.tsx)
 * and server components (applicant-documents-section.tsx), so it must
 * not depend on any "server-only" service-layer type. `null` is not a
 * real enum value; it stands for "no active document at all for this
 * requirement" (the same meaning every call site already uses `null`
 * for), which visually is the same "missing" state as `rejected`.
 */
export type DocumentStatusAmpelValue = "pending_upload" | "uploaded" | "verified" | "rejected" | "superseded";

type AmpelPresentation = {
  Icon: typeof CircleCheck;
  colorClassName: string;
};

// One shared status -> icon/color mapping, reused by every place a
// document status is rendered (applicant-facing and Office-facing
// alike) so the same status always carries the same visual meaning.
// Colors reuse this project's already-established palette (never new
// ones): emerald-600 already means "done/positive" (workflow_status
// export_ready, reminder "sent"); red-600 is the existing universal
// error/rejection color; amber-600 already means "attention/pending"
// (applicant status in_progress, informational banners); brand-muted
// is the existing neutral "inactive/no status" color (applicant status
// archived, workflow "not started", reminder "claimed").
//
// Green covers everything clearly *done* from the user's own point of
// view — 'uploaded' (the applicant successfully submitted a file) and
// 'verified' (Office confirmed it) both read as green, regardless of
// whether Office has formally acted on it yet; a document sitting in
// 'uploaded' is not a problem an Office user needs to chase, so it must
// not carry the same amber "needs attention" signal as a genuine
// pending state. Amber is reserved for 'pending_upload' — the one
// document_status_enum value that is a real, already-handled waiting
// state (upload started but not yet confirmed; the storage object
// isn't guaranteed to exist yet — see documents-form.tsx's own
// ClientDocumentRecord and this project's DOCUMENT_STATUS_LABELS,
// which already render it as "Upload noch nicht bestätigt" today, on
// both the applicant and Office side). No new business status is
// introduced for this — only the icon/color layered onto values that
// already exist and are already rendered.
//
// Icons are deliberately one consistent family (Circle + a marker)
// rather than a different icon shape per meaning — restrained, not
// decorative, per this ticket's own "not many different icons for
// equivalent meanings" instruction.
const AMPEL_PRESENTATION: Record<DocumentStatusAmpelValue, AmpelPresentation> = {
  pending_upload: { Icon: CircleDot, colorClassName: "text-amber-600" },
  uploaded: { Icon: CircleCheck, colorClassName: "text-emerald-600" },
  verified: { Icon: CircleCheck, colorClassName: "text-emerald-600" },
  rejected: { Icon: CircleX, colorClassName: "text-red-600" },
  superseded: { Icon: Circle, colorClassName: "text-brand-muted" },
};

const MISSING_PRESENTATION: AmpelPresentation = { Icon: CircleX, colorClassName: "text-red-600" };

export type DocumentStatusIconProps = {
  status: DocumentStatusAmpelValue | null;
  className?: string;
};

/**
 * A small colored status icon, always meant to sit directly beside the
 * existing status text this project's label functions already render
 * (formatDocumentStatusLabel, statusLabel, documentStatusLabel) — never
 * a replacement for that text. `aria-hidden` because the adjacent text
 * is always the authoritative, screen-reader-visible source of the
 * same information (same "status is never color/icon-alone" invariant
 * applicant-status-badge.tsx and workflow-status-badge.tsx already
 * document for their own badges).
 */
export function DocumentStatusIcon({ status, className }: DocumentStatusIconProps) {
  const { Icon, colorClassName } = status === null ? MISSING_PRESENTATION : AMPEL_PRESENTATION[status];
  // size-5 (1.25rem / 20px) — up from the initial size-4 (16px) per
  // review feedback: small enough to stay restrained beside the
  // existing text, large enough for a genuine quick-glance signal.
  return <Icon aria-hidden="true" className={clsx("size-5 shrink-0", colorClassName, className)} />;
}
