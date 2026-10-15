import { readFile } from "node:fs/promises";
import path from "node:path";
import fontkit from "@pdf-lib/fontkit";
import { PDFDocument } from "pdf-lib";
import {
  formatBerlinDate,
  formatBerlinDateTime,
  formatFieldValue,
  describeAccessEvent,
  formatFileSize,
  formatUtcDateTime,
  DOCUMENT_SIDE_LABELS,
  DOCUMENT_STATUS_LABELS,
} from "./format";
import { PdfWriter } from "./pdf-writer";
import type { SubmissionSnapshot } from "./snapshot";

// Einreichungsnachweis renderer. Input: the immutable submission snapshot (already integrity-
// verified by parseStoredSnapshot). It reads no mutable data, performs no lookups and never asks
// the current catalog for wording: every label, option text and declaration wording printed here
// was captured in the snapshot at submit time. Output is deterministic - same snapshot and
// generator version give byte-identical bytes (fixed embedded font names, document dates taken from
// the snapshot, no random ids).

/** Bump on ANY change to the layout or wording of the receipt. Recorded with every stored PDF. */
// receipt-pdf/1  generic layout (navy accent, no logo). Receipts finalized with it are stored and never
//                regenerated, so they stay byte-identical.
// receipt-pdf/2  PowerPeople branding: logo header, pink/charcoal palette, shaded information panels.
//                Same evidence content and wording as /1.
export const RECEIPT_GENERATOR_VERSION = "receipt-pdf/2";

const FONT_DIR = path.join(process.cwd(), "lib", "receipt", "fonts");
// The PowerPeople logo trimmed to its content (public/powerpeople-logo.png without its transparent
// padding), 480 x 209 px. Drawn 34 pt high: about 440 dpi, comfortably above the 300 dpi print minimum.
const LOGO_PATH = path.join(process.cwd(), "lib", "receipt", "assets", "powerpeople-logo.png");
const LOGO_HEIGHT_PT = 34;
const LOGO_ASPECT = 480 / 209;

let cachedLogo: Promise<Uint8Array> | null = null;
function loadLogoBytes() {
  cachedLogo ??= readFile(LOGO_PATH);
  cachedLogo.catch(() => {
    cachedLogo = null;
  });
  return cachedLogo;
}

let cachedFonts: Promise<{ regular: Uint8Array; bold: Uint8Array }> | null = null;
function loadFontBytes() {
  cachedFonts ??= Promise.all([
    readFile(path.join(FONT_DIR, "NotoSans_400Regular.ttf")),
    readFile(path.join(FONT_DIR, "NotoSans_700Bold.ttf")),
  ]).then(([regular, bold]) => ({ regular, bold }));
  // A failed read must not poison later attempts.
  cachedFonts.catch(() => {
    cachedFonts = null;
  });
  return cachedFonts;
}

export type RenderMeta = {
  /** applicant_submissions.id - printed as the Nachweis-ID. */
  submissionId: string;
  /** applicant_submissions.snapshot_sha256 - printed, so the PDF names the exact evidence. */
  snapshotSha256: string;
};

/** Light grey information panel behind the key identification and integrity rows. */
const SHADED = { shaded: true } as const;

function fieldText(snapshot: SubmissionSnapshot, id: string): string | null {
  for (const section of snapshot.sections) {
    const field = section.fields.find((candidate) => candidate.id === id);
    if (field && field.status === "answered" && typeof field.value === "string" && field.value.trim() !== "") {
      return field.value;
    }
  }
  return null;
}

const NETWORK_LABEL = "Netzwerkdaten (IP-Adresse, Browser)";

const NETWORK_UNAVAILABLE_NOTES: Record<string, string> = {
  ip_missing: "Bei der Einreichung wurde keine IP-Adresse übermittelt.",
  ip_invalid: "Die übermittelte IP-Adresse war ungültig und wurde nicht gespeichert.",
};

/**
 * Network evidence has three distinct states, never blurred:
 *  - not collected (snapshot /1, or collection inactive): "Nicht erhoben"
 *  - unavailable (collection active, no valid address): "Nicht verfügbar" with the reason
 *  - collected: the recorded values, labelled by who asserted them, with the limits of their meaning
 */
function renderNetworkEvidence(writer: PdfWriter, snapshot: SubmissionSnapshot): void {
  const network = snapshot.network;

  if (network.status === "collected") {
    writer.row(NETWORK_LABEL, "Bei der Einreichung vom Server aufgezeichnet");
    writer.row("IP-Adresse", network.client_ip ?? "–", { note: "Vom Server aufgezeichnet (Quelle: Webserver / Reverse-Proxy)." });
    writer.row("Browser (User-Agent)", userAgentText(network), { note: "Vom Browser selbst angegeben, nicht überprüft." });
    if (network.captured_at) {
      writer.row("Zeitpunkt der Aufzeichnung", formatBerlinDateTime(network.captured_at), {
        note: formatUtcDateTime(network.captured_at),
      });
    }
    writer.paragraph(
      "IP-Adresse und User-Agent sind technische Verbindungsdaten. Sie belegen nicht die Identität der " +
        "einreichenden Person: Mehrere Personen können dieselbe IP-Adresse verwenden, und der User-Agent wird vom " +
        "Browser selbst angegeben.",
      { muted: true, size: 8.5 },
    );
    return;
  }

  if (network.status === "unavailable") {
    writer.row(NETWORK_LABEL, "Nicht verfügbar", {
      note: NETWORK_UNAVAILABLE_NOTES[network.reason ?? ""] ?? "Die Netzwerkdaten konnten nicht ermittelt werden.",
    });
    if (network.user_agent_status === "present") {
      writer.row("Browser (User-Agent)", userAgentText(network), { note: "Vom Browser selbst angegeben, nicht überprüft." });
    }
    return;
  }

  writer.row(NETWORK_LABEL, network.status === "not_collected" ? "Nicht erhoben" : network.status);
}

function userAgentText(network: SubmissionSnapshot["network"]): string {
  if (network.user_agent_status === "present" && network.user_agent) {
    return network.user_agent_truncated ? `${network.user_agent} (gekürzt)` : network.user_agent;
  }
  return network.user_agent_status === "invalid" ? "Ungültig (nicht gespeichert)" : "Nicht übermittelt";
}

export async function renderSubmissionReceipt(snapshot: SubmissionSnapshot, meta: RenderMeta): Promise<Uint8Array> {
  const [fontBytes, logoBytes] = await Promise.all([loadFontBytes(), loadLogoBytes()]);

  const doc = await PDFDocument.create({ updateMetadata: false });
  doc.registerFontkit(fontkit);
  // Full embedding on purpose: pdf-lib's glyph subsetting of these TTFs drops glyph outlines in
  // some viewers (letters vanish), and a complete font keeps every Unicode name drawable.
  const regular = await doc.embedFont(fontBytes.regular, { subset: false, customName: "PPREGA+NotoSans-Regular" });
  const bold = await doc.embedFont(fontBytes.bold, { subset: false, customName: "PPBOLD+NotoSans-Bold" });

  const logoImage = await doc.embedPng(logoBytes);
  const writer = new PdfWriter(
    doc,
    { regular, bold },
    { image: logoImage, width: LOGO_HEIGHT_PT * LOGO_ASPECT, height: LOGO_HEIGHT_PT },
  );
  const legacy = snapshot.capture.evidence_level === "legacy_unconfirmed";
  const submittedAt = new Date(snapshot.submitted_at);

  // ---- Title and identification -------------------------------------------------------------
  writer.title("Einreichungsnachweis", "Nachweis über die Einreichung der Onboarding-Angaben");

  if (legacy) {
    writer.notice(
      "Altbestand – nicht bestätigt: Diese Einreichung wurde über einen Aufruf erfasst, der weder die angezeigte " +
        "Formularfassung noch die einreichende Sitzung bestätigen konnte. Die unten wiedergegebenen Texte und " +
        "Bestätigungen entsprechen der Fassung, die für diese Einreichung zugeordnet wurde; sie sind nicht als vom " +
        "System bestätigter Stand der angezeigten Seite zu verstehen.",
    );
  }

  const firstName = fieldText(snapshot, "personal.first_name");
  const lastName = fieldText(snapshot, "personal.last_name");
  const name = [firstName, lastName].filter((part): part is string => part !== null).join(" ");

  writer.heading("Vorgang");
  writer.row("Bewerber:in", name || "–", SHADED);
  writer.row("E-Mail-Adresse", fieldText(snapshot, "registration.email") ?? "–", SHADED);
  writer.row("Eingereicht am", formatBerlinDateTime(snapshot.submitted_at), {
    note: formatUtcDateTime(snapshot.submitted_at),
    shaded: true,
  });
  writer.row("Nachweis-ID", meta.submissionId, SHADED);
  writer.row("Formularfassung", snapshot.form_version, SHADED);
  writer.row(
    "Nachweisstufe",
    legacy ? "Altbestand (nicht bestätigt)" : "Bestätigt (Formularfassung und Sitzung nachgewiesen)",
    SHADED,
  );

  // ---- Questionnaire sections -----------------------------------------------------------------
  for (const section of snapshot.sections) {
    writer.heading(section.title);
    if (section.intro) writer.paragraph(section.intro, { muted: true });

    const groupHeading = new Map(section.groups.map((group) => [group.id, group]));
    let currentGroup: string | null = null;
    for (const field of section.fields) {
      const groupId = field.group ?? null;
      if (groupId !== currentGroup) {
        currentGroup = groupId;
        const group = groupId ? groupHeading.get(groupId) : undefined;
        if (group) {
          writer.subheading(group.heading);
          if (group.help) writer.paragraph(group.help, { muted: true, size: 8.5 });
        }
      }
      const formatted = formatFieldValue(field);
      writer.row(field.label, formatted.value, formatted.note ? { note: formatted.note } : {});
    }
  }

  // ---- Documents as of submission -------------------------------------------------------------
  writer.heading("Hochgeladene Dokumente");
  writer.paragraph(
    "Stand zum Zeitpunkt der Einreichung. Die Dokumentinhalte sind nicht Bestandteil dieses Nachweises; " +
      "der Prüfstatus kann sich seitdem geändert haben.",
    { muted: true, size: 8.5 },
  );
  if (snapshot.documents.as_of_submission.length === 0) {
    writer.paragraph("Zum Zeitpunkt der Einreichung war kein Dokument hochgeladen.");
  } else {
    writer.table(
      [
        { header: "Dokument", weight: 3 },
        { header: "Dateiname", weight: 3.4 },
        { header: "Größe", weight: 1.2 },
        { header: "Status", weight: 1.6 },
        { header: "Hochgeladen am", weight: 2.4 },
      ],
      snapshot.documents.as_of_submission.map((document) => [
        document.side && DOCUMENT_SIDE_LABELS[document.side]
          ? `${document.label} (${DOCUMENT_SIDE_LABELS[document.side]})`
          : document.label,
        document.original_filename ?? "–",
        formatFileSize(document.file_size),
        DOCUMENT_STATUS_LABELS[document.status] ?? document.status,
        document.uploaded_at ? formatBerlinDateTime(document.uploaded_at) : "–",
      ]),
    );
  }
  if (snapshot.documents.outstanding.length > 0) {
    writer.subheading("Zum Zeitpunkt der Einreichung noch nicht hochgeladen");
    for (const outstanding of snapshot.documents.outstanding) {
      writer.row(outstanding.label, outstanding.is_required ? "Erforderlich" : "Optional");
    }
  }

  // ---- Declarations -----------------------------------------------------------------------------
  writer.heading("Erklärungen und Bestätigungen");
  writer.paragraph(
    "Ausdrückliche Bestätigungen der Bewerber:in beim Absenden. Der Wortlaut ist die Fassung, die ihr zum " +
      "Zeitpunkt der Einreichung angezeigt wurde.",
    { muted: true, size: 8.5 },
  );
  for (const declaration of snapshot.declarations) {
    if (declaration.group_heading) writer.subheading(declaration.group_heading);
    if (declaration.group_help) writer.paragraph(declaration.group_help, { muted: true, size: 8.5 });
    writer.paragraph(`„${declaration.wording_plain}“`);
    if (declaration.status === "confirmed" && declaration.confirmed_at) {
      writer.row("Bestätigung", "Ausdrücklich bestätigt", {
        note: `${formatBerlinDateTime(declaration.confirmed_at)} (${formatUtcDateTime(declaration.confirmed_at)})`,
      });
    } else {
      writer.row("Bestätigung", "Nicht vorgelegt", {
        note: "Die Erklärung wurde nicht angezeigt, weil sie auf diese Einreichung nicht zutraf (kein Dokument hochgeladen).",
      });
    }
    writer.gap(4);
  }
  writer.subheading("Datenschutzhinweis");
  writer.row("Bestätigte Version", snapshot.privacy_notice.version);
  if (snapshot.privacy_notice.consistent_with_catalog === false) {
    writer.row("Hinweis", "Die bestätigte Version weicht von der Version ab, auf die sich der Wortlaut bezieht.");
  } else {
    if (snapshot.privacy_notice.document_path) writer.row("Dokument", snapshot.privacy_notice.document_path);
    if (snapshot.privacy_notice.document_sha256) writer.row("Dokument SHA-256", snapshot.privacy_notice.document_sha256);
  }

  // ---- Technical evidence -----------------------------------------------------------------------
  writer.heading("Technische Nachweise");
  writer.paragraph(
    "Die Angaben unten beschreiben aufgezeichnete Ereignisse. Mit „abgeleitet“ gekennzeichnete Angaben wurden " +
      "nicht direkt aufgezeichnet, sondern aus anderen Daten geschlossen. Sie belegen keine Identität.",
    { muted: true, size: 8.5 },
  );
  writer.row("Anlage des Vorgangs", describeAccessEvent(snapshot.access.origin));
  writer.row("Erster Zugang (Sitzung)", describeAccessEvent(snapshot.access.first_session));
  writer.row("Einreichende Sitzung", describeAccessEvent(snapshot.access.submission_session));
  writer.row("Aufgebaute Sitzungen", String(snapshot.access.sessions_established));
  writer.row(
    "Identitätsprüfung",
    snapshot.identity_assurance.level === "none" ? "Keine" : snapshot.identity_assurance.level,
    snapshot.identity_assurance.statement ? { note: snapshot.identity_assurance.statement } : {},
  );
  renderNetworkEvidence(writer, snapshot);
  writer.row("Erfasste Fragen", `${snapshot.capture.fields_applicable} anwendbar von ${snapshot.capture.fields_total}`);

  writer.heading("Integrität");
  writer.row("Snapshot SHA-256", meta.snapshotSha256, SHADED);
  writer.row("Katalog SHA-256", snapshot.catalog_sha256, SHADED);
  writer.row("Erzeugt mit", RECEIPT_GENERATOR_VERSION, SHADED);
  writer.paragraph(
    "Dieser Nachweis wurde aus dem unveränderlichen Einreichungs-Snapshot erzeugt. Spätere Änderungen an den " +
      "Stammdaten verändern ihn nicht.",
    { muted: true, size: 8.5 },
  );
  if (writer.hadUnrenderableCharacters) {
    writer.paragraph(
      "Hinweis: Einzelne Zeichen konnten in diesem Dokument nicht dargestellt werden und sind durch „?“ ersetzt. " +
        "Der unveränderte Wert ist im gespeicherten Snapshot enthalten.",
      { muted: true, size: 8.5 },
    );
  }

  writer.stampPages(
    `Einreichungsnachweis · eingereicht ${formatBerlinDate(snapshot.submitted_at)} · ${meta.snapshotSha256.slice(0, 12)} · Vertraulich`,
    `Einreichungsnachweis${name ? ` · ${name}` : ""}`,
  );

  doc.setTitle("Einreichungsnachweis");
  doc.setSubject("Nachweis über die Einreichung der Onboarding-Angaben");
  doc.setProducer(`PowerPeople ${RECEIPT_GENERATOR_VERSION}`);
  doc.setCreator("PowerPeople Onboarding");
  doc.setAuthor("PowerPeople");
  doc.setCreationDate(submittedAt);
  doc.setModificationDate(submittedAt);

  return doc.save({ useObjectStreams: false });
}
