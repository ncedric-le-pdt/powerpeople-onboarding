import { readFile } from "node:fs/promises";
import path from "node:path";
import fontkit from "@pdf-lib/fontkit";
import { PDFDocument } from "pdf-lib";
import { formatBerlinDate, formatBerlinDateTime } from "@/lib/receipt/format";
import { PdfWriter } from "@/lib/receipt/pdf-writer";

// Belehrungen completion document renderer. Input: the immutable submission (see
// get_belehrung_completion_source). Reads nothing else and is deterministic: the same source and
// generator version give byte-identical bytes (fixed font names, dates taken from the submission).

/** Bump on ANY change to the layout or wording of the document. Recorded with every stored PDF. */
export const COMPLETION_GENERATOR_VERSION = "belehrung-completion-pdf/1";

const FONT_DIR = path.join(process.cwd(), "lib", "receipt", "fonts");

export type CompletionStage = {
  stage: "sicherheit" | "folgebelehrung";
  videoVersion: number | null;
  questionSetVersion: number | null;
  videoEndedAt: string;
  passedAt: string;
  renewalDueOn: string;
};

/** Which zvoove convention a Personalnummer comes from (zvoove_links.personalnummer_source). */
export type PersonalnummerSource = "external_payroll_employee_number" | "candidate_id";

export const PERSONALNUMMER_SOURCES: readonly PersonalnummerSource[] = ["external_payroll_employee_number", "candidate_id"];

export type CompletionSource = {
  submissionId: string;
  applicantId: string;
  firstName: string | null;
  lastName: string | null;
  personalnummer: string | null;
  personalnummerSource: PersonalnummerSource | null;
  submittedAt: string;
  confirmationTextVersion: string;
  confirmationText: string;
  stages: CompletionStage[];
};

export const STAGE_TITLES = {
  sicherheit: "Sicherheitsbelehrung",
  folgebelehrung: "Folgebelehrung Infektionsschutz",
} as const;

/** `YYYY-MM-DD` (a Postgres date) -> `DD.MM.YYYY`. */
export function formatIsoDate(value: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  return match ? `${match[3]}.${match[2]}.${match[1]}` : value;
}

/** Name of the Office / Lohn download. Unchanged since BEL-P3; NOT unique per document. */
export function completionFilename(submittedAt: string): string {
  const [day, month, year] = formatBerlinDate(submittedAt).split(".");
  return `Belehrungsnachweis_${year}-${month}-${day}.pdf`;
}

/**
 * File name for sending the PDF to another system (the zvoove export, a separate step). Derived only from
 * immutable facts of the stored document: the Berlin submission date and the first 8 hex characters of the
 * PDF's SHA-256. Two documents of the same day have different bytes (the submission id is printed in them) and
 * therefore different names; the same document always has the same name. It contains no personal data.
 * It is a label for people, never an identity: the full SHA-256 stays the key everywhere.
 */
export function completionExportFilename(submittedAt: string, pdfSha256: string): string {
  if (!/^[0-9a-f]{64}$/.test(pdfSha256)) throw new Error("completionExportFilename: invalid sha256");
  return completionFilename(submittedAt).replace(/\.pdf$/, `_${pdfSha256.slice(0, 8)}.pdf`);
}

/** Raised instead of printing a document without a Personalnummer: no such document is ever produced. */
export class CompletionIdentityUnavailableError extends Error {
  constructor() {
    super("completion identity unavailable");
    this.name = "CompletionIdentityUnavailableError";
  }
}

/**
 * The identity exactly as it is printed into the PDF AND recorded with the stored document - one value, one
 * function, so the two can never differ. Null when there is nothing valid to print.
 */
export function renderedIdentity(
  source: Pick<CompletionSource, "personalnummer" | "personalnummerSource">,
): { personalnummer: string; source: PersonalnummerSource } | null {
  const personalnummer = source.personalnummer?.trim();
  if (!personalnummer || !source.personalnummerSource || !PERSONALNUMMER_SOURCES.includes(source.personalnummerSource)) {
    return null;
  }
  return { personalnummer, source: source.personalnummerSource };
}

let cachedFonts: Promise<{ regular: Uint8Array; bold: Uint8Array }> | null = null;
function loadFontBytes() {
  cachedFonts ??= Promise.all([
    readFile(path.join(FONT_DIR, "NotoSans_400Regular.ttf")),
    readFile(path.join(FONT_DIR, "NotoSans_700Bold.ttf")),
  ]).then(([regular, bold]) => ({ regular, bold }));
  cachedFonts.catch(() => {
    cachedFonts = null;
  });
  return cachedFonts;
}

export async function renderCompletionDocument(source: CompletionSource): Promise<Uint8Array> {
  const fontBytes = await loadFontBytes();
  const doc = await PDFDocument.create({ updateMetadata: false });
  doc.registerFontkit(fontkit);
  const regular = await doc.embedFont(fontBytes.regular, { subset: false, customName: "PPREGA+NotoSans-Regular" });
  const bold = await doc.embedFont(fontBytes.bold, { subset: false, customName: "PPBOLD+NotoSans-Bold" });
  const writer = new PdfWriter(doc, { regular, bold });

  const identity = renderedIdentity(source);
  if (!identity) throw new CompletionIdentityUnavailableError();

  const name = [source.firstName, source.lastName].filter((part) => part && part.trim()).join(" ");

  writer.title("Belehrungsnachweis", "Nachweis über den Abschluss der Pflichtbelehrungen");

  writer.heading("Mitarbeiter:in");
  writer.row("Name", name || "Keine Angabe");
  writer.row("Personalnummer", identity.personalnummer);

  writer.heading("Belehrungen");
  for (const stage of source.stages) {
    writer.subheading(STAGE_TITLES[stage.stage]);
    writer.row("Video bis zum Ende abgespielt", formatBerlinDateTime(stage.videoEndedAt));
    writer.row("Fragen bestanden", formatBerlinDateTime(stage.passedAt));
    writer.row("Erneuerung fällig", formatIsoDate(stage.renewalDueOn));
    writer.row(
      "Versionen",
      `Video ${stage.videoVersion ?? "–"}, Fragen ${stage.questionSetVersion ?? "–"}`,
    );
  }
  writer.paragraph(
    "„Video bis zum Ende abgespielt“ beschreibt das aufgezeichnete Ereignis, nicht den Nachweis, dass das Video angesehen wurde.",
    { muted: true, size: 8.5 },
  );

  writer.heading("Verbindliche Bestätigung");
  writer.row("Abgegeben am", formatBerlinDateTime(source.submittedAt));
  writer.row("Fassung des Bestätigungstexts", source.confirmationTextVersion);
  writer.subheading("Wortlaut");
  for (const line of source.confirmationText.split("\n")) {
    if (line.trim() !== "") writer.paragraph(line);
  }

  writer.heading("Integrität");
  writer.row("Nachweis-ID", source.submissionId);
  writer.row("Erzeugt mit", COMPLETION_GENERATOR_VERSION);
  writer.paragraph(
    "Dieser Nachweis wurde aus der unveränderlichen Abgabe erzeugt. Spätere Änderungen an den Stammdaten verändern ihn nicht.",
    { muted: true, size: 8.5 },
  );

  writer.stampPages(
    `Belehrungsnachweis · abgegeben ${formatBerlinDate(source.submittedAt)} · ${source.submissionId.slice(0, 8)} · Vertraulich`,
    `Belehrungsnachweis${name ? ` · ${name}` : ""}`,
  );

  const submitted = new Date(source.submittedAt);
  doc.setTitle("Belehrungsnachweis");
  doc.setSubject("Nachweis über den Abschluss der Pflichtbelehrungen");
  doc.setProducer(`PowerPeople ${COMPLETION_GENERATOR_VERSION}`);
  doc.setCreator("PowerPeople Onboarding");
  doc.setAuthor("PowerPeople");
  doc.setCreationDate(submitted);
  doc.setModificationDate(submitted);
  return doc.save({ useObjectStreams: false });
}
