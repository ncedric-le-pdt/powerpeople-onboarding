"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";

type BatchExportButtonProps = {
  selectedApplicantIds: string[];
};

const GENERIC_ERROR_MESSAGE = "Der Export konnte nicht erstellt werden. Bitte versuchen Sie es erneut.";
const FALLBACK_FILENAME = "PowerPeople_Export.zip";

/**
 * Same Content-Disposition parsing as components/office/export-actions.tsx's
 * own extractFilename — recreated here rather than shared, since both
 * are small, self-contained, and the ticket's Part B explicitly keeps
 * single-export behavior untouched (importing from that file would
 * create a coupling neither side asked for).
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
 * "Dokumente von N Bewerbern herunterladen" (renamed from "N Bewerber
 * exportieren" in Ticket T9.4 — this action only downloads a ZIP of
 * document bundles; it does not export anyone to Zvoove or transition
 * any applicant's workflow status, exactly like the single-applicant
 * "Dokumente herunterladen" button it mirrors). Disabled at zero
 * selected, same POST-then-Blob-download pattern as that button, just
 * against the batch route and with a list of ids in the request body
 * instead of one id in the URL.
 */
export function BatchExportButton({ selectedApplicantIds }: BatchExportButtonProps) {
  const [isExporting, setIsExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);

  const selectedCount = selectedApplicantIds.length;
  const label =
    selectedCount === 1
      ? "Dokumente von 1 Bewerber herunterladen"
      : `Dokumente von ${selectedCount} Bewerbern herunterladen`;

  async function handleBatchExport() {
    setExportError(null);
    setIsExporting(true);

    try {
      const response = await fetch("/office/applicants/batch-export", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ applicantIds: selectedApplicantIds }),
      });

      if (!response.ok) {
        let message = GENERIC_ERROR_MESSAGE;
        try {
          const responseBody = (await response.json()) as { error?: string };
          if (responseBody.error) {
            message = responseBody.error;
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
    <div className="flex flex-col items-start gap-1.5 sm:items-end">
      <Button type="button" onClick={handleBatchExport} disabled={selectedCount === 0 || isExporting}>
        {isExporting ? "Dokumente werden heruntergeladen…" : label}
      </Button>
      {exportError && (
        <p role="alert" className="text-sm text-red-600">
          {exportError}
        </p>
      )}
    </div>
  );
}
