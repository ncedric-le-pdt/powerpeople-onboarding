import "server-only";
import { formatGreeting, renderEmail, type RenderedEmail } from "@/lib/email/layout";

export type LohnRejectionBranchEmailInput = {
  applicantName: string;
  branch: string;
  documentLabel: string;
  /** The reason Lohn entered, as stored. Rendered escaped; never interpreted as markup. */
  rejectionReason: string;
  /** Omitted from the email when unknown. */
  lohnStaffName: string | null;
  /** Already formatted in Europe/Berlin. */
  rejectedAt: string;
  officeUrl: string;
};

/** Names are free text and end up in the subject, so line breaks and control characters are collapsed. */
export function toSingleLine(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f\u2028\u2029\s]+/g, " ").trim();
}

/** Internal email to a Niederlassung. No attachments, no tokens, no applicant contact or bank data. */
export function buildLohnRejectionBranchEmail(input: LohnRejectionBranchEmailInput): RenderedEmail {
  const staff = input.lohnStaffName ? toSingleLine(input.lohnStaffName) : "";
  const name = toSingleLine(input.applicantName);
  return renderEmail({
    subject: `Dokument abgelehnt – ${name}`,
    preheader: "Die Lohnabteilung hat ein Dokument abgelehnt.",
    greeting: formatGreeting(null),
    blocks: [
      { type: "paragraph", text: "die Lohnabteilung hat ein Dokument abgelehnt." },
      {
        type: "list",
        items: [
          { text: `Bewerber:in: ${name}` },
          { text: `Niederlassung: ${input.branch}` },
          { text: `Dokument: ${input.documentLabel}` },
          ...(staff ? [{ text: `Abgelehnt von: ${staff} (Lohn)` }] : []),
          { text: `Zeitpunkt: ${input.rejectedAt} Uhr` },
        ],
      },
      { type: "quote", label: "Begründung:", text: input.rejectionReason },
      { type: "paragraph", text: "Bitte prüfen Sie den Fall und veranlassen Sie die erforderlichen Schritte." },
      { type: "button", label: "Fall im Office öffnen", url: input.officeUrl },
    ],
    reason: "Sie erhalten diese interne E-Mail als zuständige Niederlassung.",
  });
}
