import { Card } from "@/components/ui/card";

export const dynamic = "force-dynamic";

const MESSAGES: Record<string, string> = {
  abgelaufen: "Dieser Link ist abgelaufen. Bitte wende dich an PowerPeople, damit du einen neuen Link erhältst.",
  ungueltig:
    "Dieser Link ist ungültig oder wurde ersetzt. Bitte nutze den neuesten Link aus deiner E-Mail oder wende dich an PowerPeople.",
  fehler: "Der Bereich ist gerade nicht erreichbar. Bitte versuche es später erneut.",
  sitzung:
    "Deine Sitzung ist abgelaufen oder der Zugang wurde widerrufen. Bitte öffne den Link aus deiner E-Mail erneut.",
};

/** Neutral message only: no employee data, and the reasons never reveal whether a record exists. */
export default async function BelehrungenInvalidPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const { grund } = await searchParams;
  const message = (typeof grund === "string" && MESSAGES[grund]) || MESSAGES.sitzung;

  return (
    <Card className="mx-auto w-full max-w-md text-center">
      <h1 className="text-xl font-bold text-brand-charcoal">Zugang nicht möglich</h1>
      <p className="mt-3 text-sm text-brand-muted">{message}</p>
    </Card>
  );
}
