"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import type { OfficeWorkflowStatus } from "@/lib/office/applicant-workflow-service";

type ExportActionsProps = {
  applicantId: string;
  status: OfficeWorkflowStatus | null;
};

const GENERIC_ERROR_MESSAGE = "Der Export konnte nicht erstellt werden. Bitte versuchen Sie es erneut.";
const FALLBACK_FILENAME = "Export.zip";

/**
 * Parses the filename out of a Content-Disposition response header —
 * prefers the RFC 5987 filename* (real UTF-8 name, umlauts included)
 * over the ASCII-only filename= fallback the route also sends. Never
 * throws: an unparseable/missing header just falls back to a generic
 * name, since a wrong filename is cosmetic, never a reason to fail the
 * download.
 */
function extractFilename(contentDisposition: string | null): string {
  if (!contentDisposition) {
    return FALLBACK_FILENAME;
  }
  const utf8Match = /filename\*=UTF-8''([^;]+)/i.exec(contentDisposition);
  if (utf8Match) {
    try {
      return decodeURIComponent(utf8Match[1]);
    } catch {
      // fall through to the plain filename below
    }
  }
  const plainMatch = /filename="?([^";]+)"?/i.exec(contentDisposition);
  return plainMatch ? plainMatch[1] : FALLBACK_FILENAME;
}

/**
 * The "Dokumente herunterladen" button (renamed from "Exportieren" in
 * Ticket T9.4 — this action is now purely a local documents/download
 * utility and must never be confused with the separate structured
 * Zvoove transfer performed by ZvooveExportActions/"An zvoove
 * übertragen"). Rendered for both 'export_ready' and 'exported' (Ticket
 * T9.4 locked decision): the workflow-mutation side effect this RPC
 * used to have on a first call has been removed entirely
 * (office_record_applicant_export no longer touches
 * applicant_office_workflow at all — see the T9.4 migration), so
 * downloading the document bundle is now always workflow-neutral
 * regardless of which of these two states the applicant is in. Not
 * rendered for 'new'/'missing_info_requested'/'supplied' — no ZIP
 * eligibility change beyond adding 'exported'.
 *
 * Unlike DocumentActions' Öffnen button (which navigates a popup to a
 * Supabase Storage signed URL), this calls the Route Handler directly
 * via fetch(): the ZIP is generated fresh on every call rather than
 * pointing at anything already sitting in Storage, so there is no URL
 * to hand a popup ahead of time. The response Blob is turned into a
 * download via a synthetic, momentary <a download> click — no popup, so
 * no popup-blocker concern either.
 */
export function ExportActions({ applicantId, status }: ExportActionsProps) {
  const [isExporting, setIsExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);

  if (status !== "export_ready" && status !== "exported") {
    return null;
  }

  async function handleExport() {
    setExportError(null);
    setIsExporting(true);

    try {
      const response = await fetch(`/office/applicants/${applicantId}/export`, { method: "POST" });

      if (!response.ok) {
        let message = GENERIC_ERROR_MESSAGE;
        try {
          const body = (await response.json()) as { error?: string };
          if (body.error) {
            message = body.error;
          }
        } catch {
          // response body wasn't JSON (e.g. a framework-level 500) — keep the generic message
        }
        setExportError(message);
        return;
      }

      const blob = await response.blob();
      const filename = extractFilename(response.headers.get("Content-Disposition"));

      const objectUrl = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = objectUrl;
      link.download = filename;
      link.click();
      URL.revokeObjectURL(objectUrl);
    } catch {
      setExportError(GENERIC_ERROR_MESSAGE);
    } finally {
      setIsExporting(false);
    }
  }

  return (
    <div className="flex flex-col items-start gap-1.5 border-t border-brand-border pt-3">
      <Button type="button" onClick={handleExport} disabled={isExporting}>
        {isExporting ? "Dokumente werden heruntergeladen…" : "Dokumente herunterladen"}
      </Button>
      {exportError && (
        <p role="alert" className="text-sm text-red-600">
          {exportError}
        </p>
      )}
    </div>
  );
}
