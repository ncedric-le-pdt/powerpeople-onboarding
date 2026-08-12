import "server-only";
import PDFDocument from "pdfkit";
import { existsSync } from "node:fs";
import path from "node:path";
import {
  displayValue,
  displayBoolean,
  formatGenderLabel,
  formatMaritalStatusLabel,
  formatGermanDateOnly,
  formatEmploymentTypeLabel,
  formatEmploymentPriorityLabel,
  formatSecondaryEmploymentTypeLabel,
  formatInsuranceTypeLabel,
  formatInsuranceStatusLabel,
} from "@/lib/office/applicant-detail-labels";
import { formatCurrentStatusLabel, formatGermanDateTime } from "@/lib/office/applicant-labels";
import type { OfficeApplicantDetail } from "@/lib/office/applicant-detail-service";

export type PersonalfragebogenRow = { label: string; value: string };
export type PersonalfragebogenSection = { title: string; rows: PersonalfragebogenRow[] };

/**
 * The applicant's real, unmasked bank/tax values — deliberately a
 * separate input from OfficeApplicantDetail (whose ibanMasked/
 * taxIdMasked are for on-screen display only). Callers are expected to
 * source this from lib/applicants/profile-service.ts's
 * loadBankDetailsDraft, which already returns the raw stored values.
 */
export type UnmaskedBankDetails = {
  accountHolder: string | null;
  iban: string | null;
  taxId: string | null;
};

/**
 * Builds the Personalfragebogen's section/row content — pure data
 * shaping, no PDF/layout code, and no database access. Mirrors the
 * Office applicant detail page's own section components
 * (components/office/applicant-*-section.tsx) field-for-field and
 * label-for-label, reusing the exact same formatting helpers, so this
 * PDF never shows a value, label, or conditional row the screen doesn't
 * already show — nothing here is invented. "Dokumente" is deliberately
 * not one of these sections: the uploaded documents are included as
 * separate files inside the ZIP's Dokumente/ folder, not restated as a
 * data table here.
 */
export function buildPersonalfragebogenSections(
  detail: OfficeApplicantDetail,
  bankDetails: UnmaskedBankDetails,
): PersonalfragebogenSection[] {
  return [
    {
      title: "Übersicht",
      rows: [
        { label: "Bewerber-ID", value: detail.applicantId },
        { label: "Erstellt am", value: formatGermanDateTime(detail.createdAt) },
        { label: "Eingereicht am", value: formatGermanDateTime(detail.submittedAt) },
        { label: "Abgeschlossen am", value: formatGermanDateTime(detail.completedAt) },
      ],
    },
    {
      title: "Persönliche Daten",
      rows: [
        { label: "Vorname", value: displayValue(detail.firstName) },
        { label: "Nachname", value: displayValue(detail.lastName) },
        { label: "Geburtsdatum", value: formatGermanDateOnly(detail.dateOfBirth) },
        { label: "Geburtsort", value: displayValue(detail.placeOfBirth) },
        { label: "Geburtsland", value: displayValue(detail.countryOfBirth) },
        { label: "Staatsangehörigkeit", value: displayValue(detail.nationality) },
        { label: "Geschlecht", value: formatGenderLabel(detail.gender) },
        { label: "Familienstand", value: formatMaritalStatusLabel(detail.maritalStatus) },
      ],
    },
    {
      title: "Adresse",
      rows: [
        { label: "E-Mail", value: displayValue(detail.email) },
        { label: "Straße", value: displayValue(detail.street) },
        { label: "Hausnummer", value: displayValue(detail.houseNumber) },
        { label: "Adresszusatz", value: displayValue(detail.addressAddition) },
        { label: "Postleitzahl", value: displayValue(detail.postalCode) },
        { label: "Stadt", value: displayValue(detail.city) },
        { label: "Land", value: displayValue(detail.country) },
        { label: "Telefonnummer", value: displayValue(detail.contactPhone) },
      ],
    },
    { title: "Beschäftigung", rows: buildEmploymentRows(detail) },
    {
      title: "Bank & Steuer",
      rows: [
        { label: "Kontoinhaber", value: displayValue(bankDetails.accountHolder) },
        { label: "IBAN", value: displayValue(bankDetails.iban) },
        { label: "Steuer-ID", value: displayValue(bankDetails.taxId) },
      ],
    },
    { title: "Zusätzliche Angaben", rows: buildAdditionalInfoRows(detail) },
    {
      title: "Einreichung",
      rows: [
        { label: "Angaben als richtig bestätigt", value: displayBoolean(detail.informationCorrect) },
        { label: "Datenschutzhinweis bestätigt", value: displayBoolean(detail.privacyNoticeAcknowledged) },
        {
          label: "Dokumentenechtheit bestätigt",
          value: displayBoolean(detail.documentAuthenticityConfirmed),
        },
        { label: "Datenschutz-Version", value: displayValue(detail.privacyNoticeVersion) },
        { label: "Bestätigt am", value: formatGermanDateTime(detail.declarationsConfirmedAt) },
      ],
    },
  ];
}

// Exact same field set/order/conditionals as
// components/office/applicant-employment-section.tsx.
function buildEmploymentRows(detail: OfficeApplicantDetail): PersonalfragebogenRow[] {
  const rows: PersonalfragebogenRow[] = [
    { label: "Aktueller Status", value: formatCurrentStatusLabel(detail.currentStatus) },
  ];
  if (detail.currentStatus === "other") {
    rows.push({ label: "Sonstiger Status", value: displayValue(detail.otherCurrentStatus) });
  }
  rows.push(
    { label: "Art der Beschäftigung", value: formatEmploymentTypeLabel(detail.preferredEmploymentType) },
    { label: "Gewünschter Eintrittstermin", value: formatGermanDateOnly(detail.desiredStartDate) },
    { label: "Gewünschte Wochenstunden", value: displayValue(detail.weeklyHours) },
    {
      label: "Haupt- oder Nebenbeschäftigung",
      value: formatEmploymentPriorityLabel(detail.employmentPriority),
    },
    { label: "Nebenbeschäftigung", value: displayBoolean(detail.hasSecondaryEmployment) },
  );
  if (detail.hasSecondaryEmployment === true) {
    rows.push({
      label: "Art der Nebenbeschäftigung",
      value: formatSecondaryEmploymentTypeLabel(detail.secondaryEmploymentType),
    });
    if (detail.secondaryEmploymentType === "other") {
      rows.push({
        label: "Sonstige Nebenbeschäftigung",
        value: displayValue(detail.secondaryEmploymentOther),
      });
    }
  }
  if (detail.currentStatus === "apprentice") {
    rows.push({ label: "Ausbildungsbetrieb", value: displayValue(detail.apprenticeshipCompanyName) });
  }
  return rows;
}

// Exact same field set/order/conditionals as
// components/office/applicant-additional-info-section.tsx.
function buildAdditionalInfoRows(detail: OfficeApplicantDetail): PersonalfragebogenRow[] {
  const rows: PersonalfragebogenRow[] = [
    { label: "Versicherungsart", value: formatInsuranceTypeLabel(detail.insuranceType) },
    { label: "Versicherungsstatus", value: formatInsuranceStatusLabel(detail.insuranceStatus) },
    { label: "Krankenkasse", value: displayValue(detail.providerName) },
  ];
  if (detail.isEuCitizen === false) {
    rows.push(
      { label: "Gültiger Aufenthaltstitel", value: displayBoolean(detail.hasResidencePermit) },
      { label: "Gültige Arbeitserlaubnis", value: displayBoolean(detail.hasWorkPermit) },
    );
    if (detail.permitValidUntil) {
      rows.push({ label: "Gültig bis", value: formatGermanDateOnly(detail.permitValidUntil) });
    }
  }
  return rows;
}

// A static, statically-analyzable path expression — Next.js's build-time
// file tracing (which decides what ships into the deployed serverless
// function) only picks up files it can find by static analysis, not by
// a dynamically constructed path. Read defensively (existsSync guard
// below): the logo is a nice-to-have ("use the company logo if already
// available"), never a reason to fail the whole export.
const LOGO_PATH = path.join(process.cwd(), "public", "powerpeople-logo.png");
const LOGO_WIDTH = 140;

export type GeneratePersonalfragebogenPdfInput = {
  applicantName: string;
  sections: PersonalfragebogenSection[];
};

/**
 * Renders the Personalfragebogen entirely in memory via pdfkit, piping
 * generated chunks into a Buffer — no temp file is ever written to disk,
 * trivially satisfying the ticket's "temporary files only, never
 * permanently store" rule for the PDF. Pure layout: every value shown
 * has already been formatted/labeled by buildPersonalfragebogenSections
 * above.
 */
export async function generatePersonalfragebogenPdf(
  input: GeneratePersonalfragebogenPdfInput,
): Promise<Buffer> {
  const doc = new PDFDocument({ size: "A4", margin: 50 });
  const chunks: Buffer[] = [];
  doc.on("data", (chunk: Buffer) => chunks.push(chunk));

  const finished = new Promise<Buffer>((resolve, reject) => {
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });

  if (existsSync(LOGO_PATH)) {
    doc.image(LOGO_PATH, doc.page.margins.left, doc.y, { width: LOGO_WIDTH });
    doc.moveDown(4);
  }

  doc
    .fontSize(18)
    .font("Helvetica-Bold")
    .fillColor("#000000")
    .text("Personalfragebogen");
  doc.fontSize(11).font("Helvetica").fillColor("#555555").text(input.applicantName);
  doc.fillColor("#000000");
  doc.moveDown(1);

  for (const section of input.sections) {
    renderSection(doc, section);
  }

  doc.end();
  return finished;
}

function renderSection(doc: PDFKit.PDFDocument, section: PersonalfragebogenSection): void {
  doc.moveDown(0.75);
  doc.fontSize(13).font("Helvetica-Bold").text(section.title);
  doc
    .moveTo(doc.page.margins.left, doc.y + 2)
    .lineTo(doc.page.width - doc.page.margins.right, doc.y + 2)
    .strokeColor("#cccccc")
    .stroke();
  doc.moveDown(0.5);

  doc.fontSize(10);
  for (const row of section.rows) {
    doc.font("Helvetica-Bold").text(`${row.label}: `, { continued: true }).font("Helvetica").text(row.value);
  }
}
