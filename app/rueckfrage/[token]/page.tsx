import { Card } from "@/components/ui/card";
import { InformationRequestAnswerForm } from "@/components/information-requests/answer-form";
import { lookupInformationRequest } from "@/lib/information-requests/public-service";
import { formatGermanDateTime } from "@/lib/office/applicant-labels";
import { submitInformationRequestAnswerAction } from "./actions";

export const dynamic = "force-dynamic";

function Notice({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <Card className="mx-auto w-full max-w-md text-center">
      <h1 className="text-xl font-bold text-brand-charcoal">{title}</h1>
      <p className="mt-3 text-sm text-brand-muted">{children}</p>
    </Card>
  );
}

/**
 * Landing page of the emailed response link. Opening it only reads: it never
 * changes state, so a mail scanner or link preview that fetches it has no
 * effect. Invalid and unknown links look the same; an expired one says only
 * that it expired. The applicant's own earlier answer is never shown.
 */
export default async function InformationRequestPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const result = await lookupInformationRequest(token);

  if (result.outcome === "ok") {
    return (
      <Card className="flex flex-col gap-5">
        <h1 className="text-xl font-bold text-brand-charcoal sm:text-2xl">Rückfrage zu Ihrer Bewerbung</h1>
        <div>
          <h2 className="text-sm font-medium text-brand-muted">Nachricht von PowerPeople</h2>
          <p className="mt-2 whitespace-pre-wrap break-words rounded-lg border-l-4 border-brand-pink bg-brand-bg-secondary p-4 text-brand-charcoal">
            {result.message}
          </p>
        </div>
        <InformationRequestAnswerForm token={token} action={submitInformationRequestAnswerAction} />
      </Card>
    );
  }

  if (result.outcome === "answered") {
    return (
      <Notice title="Antwort bereits übermittelt">
        Ihre Antwort wurde am {formatGermanDateTime(result.answeredAt)} übermittelt. Eine weitere Antwort ist über
        diesen Link nicht möglich.
      </Notice>
    );
  }

  if (result.outcome === "expired") {
    return (
      <Notice title="Link abgelaufen">
        Dieser Link ist abgelaufen. Bitte wenden Sie sich an PowerPeople, damit Sie einen neuen Link erhalten.
      </Notice>
    );
  }

  if (result.outcome === "error") {
    return <Notice title="Vorübergehend nicht erreichbar">Die Seite ist gerade nicht erreichbar. Bitte versuchen Sie es später erneut.</Notice>;
  }

  return (
    <Notice title="Link ungültig">
      Dieser Link ist ungültig oder wurde ersetzt. Bitte nutzen Sie den neuesten Link aus Ihrer E-Mail oder wenden Sie
      sich an PowerPeople.
    </Notice>
  );
}
