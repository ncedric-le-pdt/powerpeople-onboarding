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

export type CompletionSource = {
  submissionId: string;
  applicantId: string;
  firstName: string | null;
  lastName: string | null;
  personalnummer: string | null;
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

export function completionFilename(submittedAt: string): string {
  const [day, month, year] = formatBerlinDate(submittedAt).split(".");
  return `Belehrungsnachweis_${year}-${month}-${day}.pdf`;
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

  const name = [source.firstName, source.lastName].filter((part) => part && part.trim()).join(" ");

  writer.title("Belehrungsnachweis", "Nachweis über den Abschluss der Pflichtbelehrungen");

  writer.heading("Mitarbeiter:in");
  writer.row("Name", name || "Keine Angabe");
  writer.row("Personalnummer", source.personalnummer?.trim() || "Keine Angabe");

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
