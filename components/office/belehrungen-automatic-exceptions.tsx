import Link from "next/link";
import { Card } from "@/components/ui/card";
import { formatApplicantName, formatGermanDateTime } from "@/lib/office/applicant-labels";
import type { AutomaticInvitationException, AutomaticInvitationExceptionReason } from "@/lib/office/belehrungen-service";

// Actionable explanations for the Office. The reason codes are the closed vocabulary of
// office_list_belehrung_automatic_exceptions; nothing here exposes an email address or a provider message.
export const AUTOMATIC_EXCEPTION_TEXT: Record<AutomaticInvitationExceptionReason, { label: string; action: string }> = {
  missing_email: {
    label: "Keine E-Mail-Adresse",
    action: "Bitte eine Einladungs-E-Mail-Adresse auf der Detailseite hinterlegen. Danach wird automatisch eingeladen.",
  },
  invalid_email: {
    label: "Ungültige E-Mail-Adresse",
    action: "Bitte die Einladungs-E-Mail-Adresse auf der Detailseite korrigieren. Danach wird automatisch eingeladen.",
  },
  no_verified_link: {
    label: "Keine geprüfte zvoove-Verknüpfung",
    action: "Die Verknüpfung mit zvoove (Personalnummer) fehlt noch. Sobald sie besteht, wird automatisch eingeladen.",
  },
  partial_export_only: {
    label: "Export nur teilweise erfolgreich",
    action: "Der Export ist nicht vollständig erfolgreich. Bitte den Export abschließen; erst dann wird automatisch eingeladen.",
  },
  send_failed_exhausted: {
    label: "Versand mehrfach fehlgeschlagen",
    action: "Der automatische Versand wurde nach mehreren Fehlversuchen beendet. Bitte die Einladung auf der Detailseite manuell senden.",
  },
};

type Props = { exceptions: AutomaticInvitationException[] };

/** New employees that the automatic first invitation skipped. Renders nothing when there are none. */
export function BelehrungenAutomaticExceptions({ exceptions }: Props) {
  if (exceptions.length === 0) return null;
  return (
    <section aria-label="Automatische Einladung: Ausnahmen" className="flex flex-col gap-3" data-testid="automatic-exceptions">
      <h2 className="text-base font-semibold text-brand-charcoal">Automatische Einladung: Ausnahmen</h2>
      <Card className="overflow-hidden p-0">
        <ul className="divide-y divide-brand-border">
          {exceptions.map((item) => {
            const text = AUTOMATIC_EXCEPTION_TEXT[item.reason];
            return (
              <li key={item.applicantId} className="flex flex-col gap-1 px-4 py-3 text-sm sm:px-5">
                <div className="flex flex-wrap items-baseline justify-between gap-x-3">
                  <Link
                    href={`/office/belehrungen/${item.applicantId}`}
                    className="font-medium text-brand-charcoal hover:text-brand-pink"
                  >
                    {formatApplicantName(item.firstName, item.lastName)}
                  </Link>
                  <span className="text-xs text-brand-muted">Exportiert {formatGermanDateTime(item.firstExportAt)}</span>
                </div>
                <p className="font-medium text-amber-900" data-reason={item.reason}>
                  {text.label}
                </p>
                <p className="text-brand-muted">{text.action}</p>
              </li>
            );
          })}
        </ul>
      </Card>
    </section>
  );
}
