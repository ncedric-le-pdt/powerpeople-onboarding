"use client";

import { Fragment, useId, useState } from "react";
import { clsx } from "clsx";
import type { DocumentRequirementRecord } from "@/lib/applicants/document-service";
import {
  DOCUMENT_REQUIREMENT_DEFINITIONS,
  DOCUMENT_TYPE,
  INFECTION_PROTECTION_INSTRUCTION_URL,
  isVisuallyRequired,
  showsSkipUploadChoice,
} from "@/lib/onboarding/document-requirements";
import {
  prepareDocumentUploadAction,
  confirmDocumentUploadAction,
  confirmDocumentReplacementAction,
  supersedeDocumentAction,
  abandonPendingDocumentUploadAction,
  setDocumentSideAction,
  createDocumentDownloadUrlAction,
} from "@/app/onboarding/[resumeTokenId]/documents/actions";
import type { ClientDocumentRecord } from "@/components/onboarding/documents-form";
import {
  ALLOWED_DOCUMENT_MIME_TYPES,
  COMPRESSION_HELP_STEPS,
  COMPRESSION_PRIVACY_WARNING,
  DOCUMENT_UPLOAD_REQUIREMENTS_TEXT,
  MAX_DOCUMENT_FILE_SIZE_BYTES,
  oversizedFileMessage,
} from "@/lib/onboarding/document-limits";
import { DOCUMENT_SIDE_LABEL, DOCUMENT_SIDES, isSidedDocumentType, type DocumentSide } from "@/lib/onboarding/document-sides";
import { Button } from "@/components/ui/button";
import { DocumentStatusIcon } from "@/components/ui/document-status-icon";

// Same generic wording used across every profile-service/document-service
// caller — duplicated here (not imported) because this is a client
// component and the server-only modules that define it cannot be
// bundled into the browser.
const GENERIC_ERROR_MESSAGE =
  "Bei der Verarbeitung Ihrer Anfrage ist ein Fehler aufgetreten. Bitte versuchen Sie es später erneut.";

// Client-side convenience validation only — mirrors the limits enforced
// server-side (prepare_document_upload / document-service.ts). The RPC
// and bucket configuration remain the authoritative enforcement layer;
// this only saves the applicant a round trip for an obviously invalid
// file.
const ALLOWED_MIME_TYPES = ALLOWED_DOCUMENT_MIME_TYPES;
type AllowedMimeType = (typeof ALLOWED_MIME_TYPES)[number];
const MAX_FILE_SIZE_BYTES = MAX_DOCUMENT_FILE_SIZE_BYTES;

function isAllowedMimeType(type: string): type is AllowedMimeType {
  return (ALLOWED_MIME_TYPES as readonly string[]).includes(type);
}

const DOCUMENT_BUCKET = "applicant-documents";

const REPLACEABLE_STATUSES = new Set(["uploaded", "rejected"]);
const REMOVABLE_STATUSES = new Set(["pending_upload", "uploaded", "rejected"]);
const DOWNLOADABLE_STATUSES = new Set(["uploaded", "verified", "rejected"]);

const DEFINITIONS_BY_TYPE = new Map(
  DOCUMENT_REQUIREMENT_DEFINITIONS.map((definition) => [definition.documentType, definition]),
);

function statusLabel(status: ClientDocumentRecord["status"]): string {
  switch (status) {
    case "pending_upload":
      return "Upload noch nicht bestätigt";
    case "uploaded":
      return "Hochgeladen";
    case "verified":
      return "Geprüft";
    case "rejected":
      return "Abgelehnt";
    case "superseded":
      return "Ersetzt";
  }
}

function validateFileLocally(file: File): string | null {
  if (file.size <= 0) {
    return "Die ausgewählte Datei ist leer.";
  }
  if (!isAllowedMimeType(file.type)) {
    return "Dieser Dateityp wird nicht unterstützt. Bitte wählen Sie eine PDF-, JPEG- oder PNG-Datei.";
  }
  if (file.size > MAX_FILE_SIZE_BYTES) {
    return oversizedFileMessage(file.size);
  }
  return null;
}

/**
 * Uploads directly to the signed-upload endpoint via XMLHttpRequest so
 * `upload.onprogress` can drive a real percentage — the installed
 * @supabase/storage-js version's uploadToSignedUrl() has no progress
 * callback of its own. This request shape (PUT, multipart form with the
 * file under an empty field name, `x-upsert` header) is not invented: it
 * mirrors uploadToSignedUrl's own implementation exactly (verified
 * against the installed SDK source and against a live signed-upload
 * call), and it still goes through the exact same short-lived,
 * server-issued signed path + token — no service-role credential is
 * ever used or exposed here, and no bytes pass through a Server Action.
 */
function uploadFileWithProgress(
  path: string,
  token: string,
  file: File,
  onProgress: (percent: number) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    if (!supabaseUrl) {
      reject(new Error("Missing NEXT_PUBLIC_SUPABASE_URL"));
      return;
    }

    const url = `${supabaseUrl}/storage/v1/object/upload/sign/${DOCUMENT_BUCKET}/${path}?token=${encodeURIComponent(token)}`;

    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url);
    xhr.setRequestHeader("x-upsert", "false");

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) {
        onProgress(Math.round((event.loaded / event.total) * 100));
      }
    };

    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve();
      } else {
        reject(new Error(`Upload failed with status ${xhr.status}`));
      }
    };
    xhr.onerror = () => reject(new Error("Upload network error"));

    const formData = new FormData();
    formData.append("cacheControl", "3600");
    formData.append("", file);
    xhr.send(formData);
  });
}

const UPLOAD_TRANSFER_ERROR_MESSAGE =
  "Die Datei konnte nicht übertragen werden. Bitte prüfen Sie Ihre Internetverbindung und laden Sie sie erneut hoch.";

type UploadPhase = "idle" | "uploading" | "confirming" | "success" | "error";

function uploadPhaseLabel(phase: UploadPhase): string {
  switch (phase) {
    case "uploading":
      return "Wird hochgeladen …";
    case "confirming":
      return "Upload wird bestätigt …";
    case "success":
      return "Erfolgreich hochgeladen";
    case "error":
      return "Upload fehlgeschlagen";
    default:
      return "Bereit";
  }
}

export type DocumentUploadRowProps = {
  resumeTokenId: string;
  requirement: DocumentRequirementRecord;
  activeDocuments: ClientDocumentRecord[];
  onDocumentsChanged: () => void;
  readOnly: boolean;
};

export function DocumentUploadRow({
  resumeTokenId,
  requirement,
  activeDocuments,
  onDocumentsChanged,
  readOnly,
}: DocumentUploadRowProps) {
  const definition = DEFINITIONS_BY_TYPE.get(requirement.documentType);
  const label = definition?.label ?? "Dokument";
  const description = definition?.description ?? null;
  const displayRequired = isVisuallyRequired(requirement);

  const [uploadPhase, setUploadPhase] = useState<UploadPhase>("idle");
  const [uploadProgress, setUploadProgress] = useState(0);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [lastConfirmedId, setLastConfirmedId] = useState<string | null>(null);
  // Set when the last chosen file was refused for its size, so the
  // compression help is shown next to the error.
  const [showCompressionHelp, setShowCompressionHelp] = useState(false);

  const [busyDocumentId, setBusyDocumentId] = useState<string | null>(null);
  const [rowErrors, setRowErrors] = useState<Record<string, string | null>>({});

  // "Jetzt hochladen" / "Später hochladen" (or "Überspringen" — see
  // skipChoiceLabel below) choice gate — one consistent pattern shared by
  // every non-blocking, inline-managed document type (Schulbescheinigung,
  // Immatrikulationsbescheinigung, Aufenthaltstitel, Arbeitserlaubnis) and
  // — as of the Mannheim pilot ticket — Infektionsschutzbelehrung too, via
  // showsSkipUploadChoice (see its own doc comment for why it's not just
  // `!requirement.isRequired`). Only shown before anything has been
  // uploaded yet — once at least one active document exists (or the row
  // is read-only), the plain upload control renders directly, same as
  // before this gate existed. Making either choice just reveals the same
  // upload control below; the "skip" choice additionally shows a small
  // acknowledgement note. This is local, transient UI state only —
  // choosing to skip persists nothing server-side (the requirement simply
  // stays unfulfilled, exactly as if the applicant had never seen this
  // row at all), matching the ticket's own "the applicant may continue"
  // non-blocking requirement.
  const showLaterUploadChoice = showsSkipUploadChoice(requirement) && !readOnly && activeDocuments.length === 0;
  const [laterUploadChoice, setLaterUploadChoice] = useState<"now" | "later" | null>(null);

  // Infektionsschutzbelehrung uses "Überspringen" per the ticket's exact
  // wording — every other gated type keeps the existing "Später
  // hochladen" label unchanged.
  const skipChoiceLabel =
    requirement.documentType === DOCUMENT_TYPE.INFECTION_PROTECTION_INSTRUCTION
      ? "Überspringen"
      : "Später hochladen";

  const newFileInputId = useId();
  const replaceInputIdPrefix = useId();

  // Once the newly confirmed document actually appears in the
  // server-refreshed activeDocuments list, the transient local "success"
  // indicator retires — derived at render time (not via an effect that
  // would call setState just to mirror a prop) since the persistent list
  // itself is now the source of truth for what's uploaded.
  const uploadConfirmedAndVisible =
    lastConfirmedId !== null && activeDocuments.some((doc) => doc.id === lastConfirmedId);
  const displayedUploadPhase: UploadPhase =
    uploadPhase === "success" && uploadConfirmedAndVisible ? "idle" : uploadPhase;

  const isUploadBusy = displayedUploadPhase === "uploading" || displayedUploadPhase === "confirming";
  const isRowBusy = isUploadBusy || busyDocumentId !== null;

  // The prepared row of a failed upload would otherwise stay pending_upload
  // and occupy the requirement's file slot, so the next try fails in
  // prepare. Server-side this acts on pending_upload only. Best-effort.
  async function releaseFailedUpload(documentId: string) {
    try {
      await abandonPendingDocumentUploadAction(resumeTokenId, { documentId });
    } catch {
      // The server also releases stale pending uploads on the next prepare.
    }
    onDocumentsChanged();
  }

  async function handleFileSelected(
    file: File,
    mode: "new" | "replace",
    replacedDocumentId?: string,
    side?: DocumentSide,
  ) {
    setUploadError(null);
    setShowCompressionHelp(false);

    const localError = validateFileLocally(file);
    if (localError || !isAllowedMimeType(file.type)) {
      setShowCompressionHelp(file.size > MAX_FILE_SIZE_BYTES);
      setUploadPhase("error");
      setUploadError(localError ?? GENERIC_ERROR_MESSAGE);
      return;
    }

    setUploadPhase("uploading");
    setUploadProgress(0);

    const prepared = await prepareDocumentUploadAction(resumeTokenId, {
      requirementId: requirement.id,
      originalFilename: file.name,
      mimeType: file.type,
      fileSize: file.size,
      replacedDocumentId: mode === "replace" ? (replacedDocumentId ?? null) : null,
      // A replacement keeps the side of the file it replaces (the database
      // enforces that); a new file of a permit document names its side.
      side: mode === "new" ? (side ?? null) : null,
    });

    if (!prepared.success) {
      setUploadPhase("error");
      setUploadError(prepared.error);
      return;
    }

    try {
      await uploadFileWithProgress(prepared.path, prepared.token, file, setUploadProgress);
    } catch (error) {
      console.error("Document upload transfer failed", error instanceof Error ? error.message : "UNKNOWN");
      await releaseFailedUpload(prepared.documentId);
      setUploadPhase("error");
      setUploadError(UPLOAD_TRANSFER_ERROR_MESSAGE);
      return;
    }

    setUploadPhase("confirming");

    const confirmed =
      mode === "replace" && replacedDocumentId
        ? await confirmDocumentReplacementAction(resumeTokenId, {
            newDocumentId: prepared.documentId,
            replacedDocumentId,
          })
        : await confirmDocumentUploadAction(resumeTokenId, {
            documentId: prepared.documentId,
          });

    if (!confirmed.success) {
      await releaseFailedUpload(prepared.documentId);
      setUploadPhase("error");
      setUploadError(confirmed.error);
      return;
    }

    setUploadPhase("success");
    setLastConfirmedId(prepared.documentId);
    onDocumentsChanged();
  }

  function handleNewFileInputChange(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    void handleFileSelected(file, "new");
  }

  function handleSideFileInputChange(event: React.ChangeEvent<HTMLInputElement>, side: DocumentSide) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    void handleFileSelected(file, "new", undefined, side);
  }

  function handleReplaceInputChange(
    event: React.ChangeEvent<HTMLInputElement>,
    documentId: string,
  ) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    void handleFileSelected(file, "replace", documentId);
  }

  async function handleRemove(documentId: string) {
    if (!window.confirm("Möchten Sie diese Datei wirklich entfernen?")) {
      return;
    }

    setRowErrors((prev) => ({ ...prev, [documentId]: null }));
    setBusyDocumentId(documentId);
    const result = await supersedeDocumentAction(resumeTokenId, { documentId });
    setBusyDocumentId(null);

    if (!result.success) {
      setRowErrors((prev) => ({ ...prev, [documentId]: result.error }));
      return;
    }

    onDocumentsChanged();
  }

  // Recovery for a file that reached Storage but whose confirmation never
  // completed (the row shows "Upload noch nicht bestätigt"). The server
  // re-verifies the stored object before confirming — nothing is trusted
  // from the browser.
  async function handleRetryConfirm(documentId: string) {
    setRowErrors((prev) => ({ ...prev, [documentId]: null }));
    setBusyDocumentId(documentId);
    const result = await confirmDocumentUploadAction(resumeTokenId, { documentId });
    setBusyDocumentId(null);

    if (!result.success) {
      setRowErrors((prev) => ({ ...prev, [documentId]: result.error }));
      return;
    }

    onDocumentsChanged();
  }

  async function handleSetSide(documentId: string, side: DocumentSide) {
    setRowErrors((prev) => ({ ...prev, [documentId]: null }));
    setBusyDocumentId(documentId);
    const result = await setDocumentSideAction(resumeTokenId, { documentId, side });
    setBusyDocumentId(null);

    if (!result.success) {
      setRowErrors((prev) => ({ ...prev, [documentId]: result.error }));
      return;
    }

    onDocumentsChanged();
  }

  async function handleDownload(documentId: string) {
    setRowErrors((prev) => ({ ...prev, [documentId]: null }));
    setBusyDocumentId(documentId);

    // Opened synchronously, inside the click handler's own user-gesture
    // window, before the `await` below — some browsers (Safari
    // reliably, Chrome under some conditions) block a window.open() that
    // happens only after an async gap, since browser "user activation"
    // does not extend across it. Redirecting this already-open blank tab
    // once the signed URL arrives avoids that.
    const downloadTab = window.open("", "_blank", "noopener,noreferrer");

    const result = await createDocumentDownloadUrlAction(resumeTokenId, { documentId });
    setBusyDocumentId(null);

    if (!result.success) {
      downloadTab?.close();
      setRowErrors((prev) => ({ ...prev, [documentId]: result.error }));
      return;
    }

    // Never persisted in state beyond this immediate use.
    if (downloadTab) {
      downloadTab.location.assign(result.signedUrl);
    } else {
      window.location.assign(result.signedUrl);
    }
  }

  // Awaiting an explicit Jetzt/Später choice — the plain upload control
  // (and its placeholder text) stay hidden until one is made.
  const isAwaitingLaterUploadChoice = showLaterUploadChoice && laterUploadChoice === null;

  const canUploadNew =
    !readOnly && !isAwaitingLaterUploadChoice && activeDocuments.length < requirement.maxFiles;

  const sided = isSidedDocumentType(requirement.documentType);
  const sidedDocuments = activeDocuments.filter((document) => document.side === "front" || document.side === "back");
  const legacyDocuments = sided ? activeDocuments.filter((document) => !document.side) : [];
  // Only a hint, never a block: one uploaded side still satisfies the
  // requirement exactly as one file always did.
  const oneSideMissing = sided && activeDocuments.length > 0 && sidedDocuments.length === 1 && legacyDocuments.length === 0;

  // One uploaded file: status, download, replace, remove. Shared by the
  // plain list and by the front/back sections of the permit documents.
  function renderDocumentItem(document: ClientDocumentRecord, replaceLabel: string) {
    const replaceInputId = `${replaceInputIdPrefix}-${document.id}`;
    return (
      <li
        key={document.id}
        className="flex flex-col gap-2 rounded-lg bg-brand-bg-secondary p-3 sm:flex-row sm:items-center sm:justify-between"
      >
        <div className="min-w-0">
          <p className="truncate text-sm font-medium text-brand-charcoal">
            {document.originalFilename}
          </p>
          <p className="flex items-center gap-1.5 text-xs text-brand-muted">
            <DocumentStatusIcon status={document.status} />
            {statusLabel(document.status)}
          </p>
          {document.status === "rejected" && document.rejectionReason && (
            <p className="text-xs text-brand-muted">
              Grund: {document.rejectionReason}
            </p>
          )}
          {rowErrors[document.id] && (
            <p role="alert" className="text-xs text-red-600">
              {rowErrors[document.id]}
            </p>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {DOWNLOADABLE_STATUSES.has(document.status) && (
            <Button
              type="button"
              variant="secondary"
              className="px-3 py-1.5 text-xs"
              disabled={isRowBusy}
              aria-busy={busyDocumentId === document.id}
              onClick={() => handleDownload(document.id)}
            >
              Herunterladen
            </Button>
          )}

          {!readOnly && document.status === "pending_upload" && (
            <Button
              type="button"
              variant="secondary"
              className="px-3 py-1.5 text-xs"
              disabled={isRowBusy}
              aria-busy={busyDocumentId === document.id}
              onClick={() => handleRetryConfirm(document.id)}
            >
              Erneut bestätigen
            </Button>
          )}

          {!readOnly && REPLACEABLE_STATUSES.has(document.status) && (
            <div>
              <label
                htmlFor={replaceInputId}
                className={clsx(
                  "inline-flex cursor-pointer items-center justify-center rounded-lg px-3 py-1.5 text-xs font-semibold ring-1 ring-inset ring-brand-pink/30 outline-none transition hover:bg-brand-pink/5 focus-visible:ring-2 focus-visible:ring-brand-pink",
                  isRowBusy && "pointer-events-none opacity-60",
                )}
              >
                {replaceLabel}
              </label>
              <input
                id={replaceInputId}
                type="file"
                accept="application/pdf,image/jpeg,image/png"
                className="sr-only"
                disabled={isRowBusy}
                onChange={(event) => handleReplaceInputChange(event, document.id)}
              />
            </div>
          )}

          {!readOnly && REMOVABLE_STATUSES.has(document.status) && (
            <Button
              type="button"
              variant="secondary"
              className="px-3 py-1.5 text-xs"
              disabled={isRowBusy}
              aria-busy={busyDocumentId === document.id}
              onClick={() => handleRemove(document.id)}
            >
              Entfernen
            </Button>
          )}
        </div>
      </li>
    );
  }

  return (
    <div className="flex flex-col gap-3 rounded-xl border border-brand-border p-4 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="font-semibold text-brand-charcoal">{label}</h3>
          {description && <p className="mt-0.5 text-sm text-brand-muted">{description}</p>}
        </div>
        <span
          className={clsx(
            "shrink-0 rounded-full px-3 py-1 text-xs font-medium",
            displayRequired
              ? "bg-brand-pink/10 text-brand-pink"
              : "bg-brand-border/60 text-brand-muted",
          )}
        >
          {displayRequired ? "Erforderlich" : "Optional"}
        </span>
      </div>

      {requirement.documentType === DOCUMENT_TYPE.INFECTION_PROTECTION_INSTRUCTION && (
        <p className="text-sm text-brand-muted">
          <a
            href={INFECTION_PROTECTION_INSTRUCTION_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="rounded font-medium text-brand-pink underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-2"
          >
            Noch keine Infektionsbelehrung? Online durchführen
          </a>
          {" "}
          <span className="text-brand-muted">(externe Webseite, öffnet in neuem Tab)</span>
        </p>
      )}

      <p className="text-xs text-brand-muted">
        {sided
          ? "Vorderseite und Rückseite getrennt hochladen (je eine Datei)."
          : requirement.maxFiles === 1
            ? "Maximal 1 Datei"
            : `Maximal ${requirement.maxFiles} Dateien`}
      </p>
      <p className="text-xs text-brand-muted">{DOCUMENT_UPLOAD_REQUIREMENTS_TEXT}</p>

      {isAwaitingLaterUploadChoice && (
        <div className="flex flex-col gap-2 rounded-lg bg-brand-bg-secondary p-3">
          <p className="text-sm text-brand-charcoal">
            Möchten Sie {label} jetzt hochladen oder später nachreichen?
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              className="px-3 py-1.5 text-xs"
              onClick={() => setLaterUploadChoice("now")}
            >
              Jetzt hochladen
            </Button>
            <Button
              type="button"
              variant="secondary"
              className="px-3 py-1.5 text-xs"
              onClick={() => setLaterUploadChoice("later")}
            >
              {skipChoiceLabel}
            </Button>
          </div>
        </div>
      )}

      {!isAwaitingLaterUploadChoice && laterUploadChoice === "later" && activeDocuments.length === 0 && (
        <p className="text-sm text-brand-muted">Sie können {label} jederzeit nachreichen.</p>
      )}

      {!isAwaitingLaterUploadChoice && activeDocuments.length === 0 && (
        <p className="flex items-center gap-1.5 text-sm text-brand-muted">
          <DocumentStatusIcon status={null} />
          {displayRequired ? "Noch nicht hochgeladen." : "Keine Datei hochgeladen."}
        </p>
      )}

      {!sided && activeDocuments.length > 0 && (
        <ul className="flex flex-col gap-2">
          {activeDocuments.map((document) => renderDocumentItem(document, `${label} ersetzen`))}
        </ul>
      )}

      {sided && !isAwaitingLaterUploadChoice && (
        <div className="flex flex-col gap-3">
          {DOCUMENT_SIDES.map((side) => {
            const sideDocument = activeDocuments.find((document) => document.side === side);
            const sideLabel = DOCUMENT_SIDE_LABEL[side];
            const sideInputId = `${newFileInputId}-${side}`;
            const canUploadSide = canUploadNew && !sideDocument;
            return (
              <section key={side} aria-label={`${label} ${sideLabel}`} className="flex flex-col gap-2 rounded-lg border border-brand-border/70 p-3">
                <h4 className="text-sm font-semibold text-brand-charcoal">{sideLabel}</h4>
                {sideDocument ? (
                  <ul className="flex flex-col gap-2">{renderDocumentItem(sideDocument, `${sideLabel} ersetzen`)}</ul>
                ) : (
                  <p className="flex items-center gap-1.5 text-sm text-brand-muted">
                    <DocumentStatusIcon status={null} />
                    Noch nicht hochgeladen.
                  </p>
                )}
                {canUploadSide && (
                  <div>
                    <label
                      htmlFor={sideInputId}
                      className={clsx(
                        "inline-flex cursor-pointer items-center justify-center rounded-lg bg-brand-pink px-4 py-2 text-sm font-semibold text-white outline-none transition hover:bg-brand-pink-hover focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-2",
                        isRowBusy && "pointer-events-none opacity-60",
                      )}
                    >
                      {`${sideLabel} hochladen`}
                    </label>
                    <input
                      id={sideInputId}
                      type="file"
                      accept="application/pdf,image/jpeg,image/png"
                      className="sr-only"
                      disabled={isRowBusy}
                      onChange={(event) => handleSideFileInputChange(event, side)}
                    />
                  </div>
                )}
              </section>
            );
          })}
          {legacyDocuments.length > 0 && (
            <section aria-label={`${label} ohne Seitenangabe`} className="flex flex-col gap-2 rounded-lg border border-brand-border/70 p-3">
              <h4 className="text-sm font-semibold text-brand-charcoal">Frühere Datei ohne Seitenangabe</h4>
              <p className="text-xs text-brand-muted">
                Sagen Sie uns, welche Seite diese Datei zeigt. Dadurch wird nur die Beschriftung geändert, die Datei bleibt unverändert.
              </p>
              <ul className="flex flex-col gap-2">
                {legacyDocuments.map((document) => (
                  <Fragment key={document.id}>
                    {renderDocumentItem(document, "Datei ersetzen")}
                    {!readOnly && (document.status === "uploaded" || document.status === "rejected") && (
                      <li className="flex flex-wrap gap-2">
                        {DOCUMENT_SIDES.filter((side) => !activeDocuments.some((other) => other.side === side)).map((side) => (
                          <Button
                            key={side}
                            type="button"
                            variant="secondary"
                            className="px-3 py-1.5 text-xs"
                            disabled={isRowBusy}
                            onClick={() => handleSetSide(document.id, side)}
                          >
                            {`Als ${DOCUMENT_SIDE_LABEL[side]} kennzeichnen`}
                          </Button>
                        ))}
                      </li>
                    )}
                  </Fragment>
                ))}
              </ul>
            </section>
          )}
          {canUploadNew && activeDocuments.length === requirement.maxFiles - 1 && legacyDocuments.length > 0 && (
            <p className="text-xs text-brand-muted">
              Für diese Unterlagen ist nur noch Platz für eine weitere Datei. Kennzeichnen Sie die bereits hochgeladene Datei oder entfernen Sie sie,
              wenn Sie beide Seiten getrennt hochladen möchten.
            </p>
          )}
          {oneSideMissing && (
            <p className="text-sm text-brand-muted">
              Bitte laden Sie nach Möglichkeit Vorder- und Rückseite hoch. Das ist keine Pflicht; fehlende Seiten können Sie auch später nachreichen.
            </p>
          )}
        </div>
      )}

      {!sided && canUploadNew && (
        <div>
          <label
            htmlFor={newFileInputId}
            className={clsx(
              "inline-flex cursor-pointer items-center justify-center rounded-lg bg-brand-pink px-4 py-2 text-sm font-semibold text-white outline-none transition hover:bg-brand-pink-hover focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-2",
              isRowBusy && "pointer-events-none opacity-60",
            )}
          >
            {`${label} auswählen`}
          </label>
          <input
            id={newFileInputId}
            type="file"
            accept="application/pdf,image/jpeg,image/png"
            className="sr-only"
            disabled={isRowBusy}
            onChange={handleNewFileInputChange}
          />
        </div>
      )}

      {displayedUploadPhase !== "idle" && (
        <div role="status" className="flex flex-col gap-1">
          <p className="text-sm text-brand-charcoal">{uploadPhaseLabel(displayedUploadPhase)}</p>
          {isUploadBusy && (
            <>
              <progress value={uploadProgress} max={100} className="h-2 w-full" />
              <span className="text-xs text-brand-muted">{uploadProgress}% hochgeladen</span>
            </>
          )}
        </div>
      )}

      {uploadError && (
        <p role="alert" className="text-sm text-red-600">
          {uploadError}
        </p>
      )}

      {showCompressionHelp && (
        <div className="flex flex-col gap-2 rounded-lg bg-brand-bg-secondary p-3 text-sm text-brand-charcoal">
          <p className="font-medium">So machen Sie die Datei kleiner:</p>
          <ul className="list-disc pl-5">
            {COMPRESSION_HELP_STEPS.map((step) => (
              <li key={step}>{step}</li>
            ))}
          </ul>
          <p className="font-medium text-amber-800">{COMPRESSION_PRIVACY_WARNING}</p>
        </div>
      )}
    </div>
  );
}
