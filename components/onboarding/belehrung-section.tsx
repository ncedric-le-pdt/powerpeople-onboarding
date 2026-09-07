"use client";

import { useState } from "react";
import { generateOrGetBelehrungAction } from "@/app/onboarding/[resumeTokenId]/review/actions";
import { Button } from "@/components/ui/button";
import type { BelehrungDisplayState } from "@/lib/applicants/belehrung-service";
import type { BelehrungType } from "@/lib/belehrungen/types";

// A clearly separate feature from Infektionsschutzbelehrung
// (components/onboarding/document-upload-row.tsx) — that one is an
// applicant-uploaded proof of external third-party training, modeled
// through applicant_documents. This section is PowerPeople's own
// generated, PowerPeople-authored PDFs (Ticket 1/2's
// applicant_belehrungen), never merged with or placed near that row.
//
// Deliberately outside the react-hook-form-driven ReviewForm: there is
// no form field here, no acknowledgement checkbox, no signature, and
// nothing here participates in submitReviewAction's payload or
// completion rules — generating or opening a Belehrung has no bearing
// on whether the applicant can submit their onboarding.

const BELEHRUNG_LABELS: Record<BelehrungType, string> = {
  sicherheitsbelehrung: "Sicherheitsbelehrung",
  folgebelehrung: "Folgebelehrung",
};

const BELEHRUNG_ORDER: BelehrungType[] = ["sicherheitsbelehrung", "folgebelehrung"];

type BelehrungSectionProps = {
  resumeTokenId: string;
  initialStates: BelehrungDisplayState[];
};

export function BelehrungSection({ resumeTokenId, initialStates }: BelehrungSectionProps) {
  const [states, setStates] = useState<Record<BelehrungType, BelehrungDisplayState>>(() => {
    const byType = {} as Record<BelehrungType, BelehrungDisplayState>;
    for (const state of initialStates) byType[state.belehrungType] = state;
    return byType;
  });
  const [loadingType, setLoadingType] = useState<BelehrungType | null>(null);
  const [errors, setErrors] = useState<Partial<Record<BelehrungType, string>>>({});

  async function handleAction(type: BelehrungType) {
    setLoadingType(type);
    setErrors((prev) => ({ ...prev, [type]: undefined }));

    // Opened synchronously, before the await, so browsers don't block it
    // as a popup — same pattern review-form.tsx already uses for
    // document downloads (handleDownload there).
    const tab = window.open("", "_blank", "noopener,noreferrer");

    const result = await generateOrGetBelehrungAction(resumeTokenId, type);
    setLoadingType(null);

    if (!result.success) {
      tab?.close();
      setErrors((prev) => ({ ...prev, [type]: result.error }));
      return;
    }

    setStates((prev) => ({ ...prev, [type]: result.state }));

    // generateOrGetBelehrungAction always carries a fresh signedUrl on
    // success — see BelehrungGenerateResult — unlike the initial
    // page-load status, which never does.
    if (tab) {
      tab.location.assign(result.signedUrl);
    } else {
      window.location.assign(result.signedUrl);
    }
  }

  return (
    <section className="flex flex-col gap-3 rounded-xl border border-brand-border p-4 sm:p-5">
      <h2 className="text-base font-semibold text-brand-charcoal">Belehrungen</h2>
      <ul className="flex flex-col gap-3">
        {BELEHRUNG_ORDER.map((type) => {
          const state = states[type];
          const isLoading = loadingType === type;
          const error = errors[type];
          return (
            <li key={type} className="flex flex-wrap items-center justify-between gap-3">
              <span className="text-sm text-brand-charcoal">{BELEHRUNG_LABELS[type]}</span>
              <div className="flex flex-col items-end gap-1">
                <Button
                  type="button"
                  variant="secondary"
                  disabled={isLoading}
                  onClick={() => handleAction(type)}
                >
                  {isLoading
                    ? "Wird erstellt …"
                    : state?.status === "generated"
                      ? "PDF öffnen / herunterladen"
                      : "Erstellen"}
                </Button>
                {error && (
                  <p role="alert" className="text-sm text-red-600">
                    {error}
                  </p>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
