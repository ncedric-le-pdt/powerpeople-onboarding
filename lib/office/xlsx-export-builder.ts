import "server-only";
import ExcelJS from "exceljs";
import { maskTrailing4 } from "@/lib/utils/masking";
import type { OfficeApplicantDetail } from "@/lib/office/applicant-detail-service";
import { OFFICE_WORKFLOW_STATUS_LABELS, CURRENT_STATUS_LABELS } from "@/lib/office/applicant-labels";
import {
  NOT_SPECIFIED_LABEL,
  formatGenderLabel,
  formatMaritalStatusLabel,
  formatEmploymentTypeLabel,
  formatEmploymentPriorityLabel,
  formatSecondaryEmploymentTypeLabel,
  formatInsuranceTypeLabel,
  formatInsuranceStatusLabel,
} from "@/lib/office/applicant-detail-labels";

export const MITARBEITERDATEN_XLSX_FILENAME = "Mitarbeiterdaten.xlsx";

const WORKSHEET_NAME = "Mitarbeiterdaten";
const DATE_ONLY_FORMAT = "dd.mm.yyyy";
const DATE_TIME_FORMAT = "dd.mm.yyyy hh:mm";

/**
 * Per-row data that isn't part of OfficeApplicantDetail itself but is
 * known at XLSX-build time regardless: the applicant's workflow status
 * (always 'export_ready' — batch-export-service only ever includes
 * applicants that passed that check) and the batch's own generation
 * instant/outer-ZIP filename. export_version/generated_at are
 * deliberately NOT included here — the required build ordering (assemble
 * content, including this workbook, *before* calling
 * office_record_batch_applicant_export) means neither is known yet when
 * this workbook is built; exportedFilename doubles as a correlation key
 * back to the applicant_export_history rows the batch eventually
 * records, all of which share this exact generated_filename by design.
 */
export type MitarbeiterdatenRowMeta = {
  exportedAt: Date;
  exportedFilename: string;
};

export type MitarbeiterdatenRow = {
  detail: OfficeApplicantDetail;
  meta: MitarbeiterdatenRowMeta;
};

/** Trims and turns "", null and undefined all into a blank cell — never invents placeholder text. */
function blank(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

/** Converts a controlled-value label lookup's own "Nicht angegeben" sentinel back into a genuinely blank cell. */
function labelOrBlank(label: string): string | null {
  return label === NOT_SPECIFIED_LABEL ? null : label;
}

/** maskTrailing4's own "–" placeholder for a null/blank raw value, translated to a blank cell (never the "–" glyph). */
function maskedOrBlank(masked: string): string | null {
  return masked === "–" ? null : masked;
}

/**
 * Date-only ISO strings (YYYY-MM-DD, e.g. dateOfBirth) and full
 * timestamps (e.g. declarationsConfirmedAt) both parse safely via
 * `new Date(iso)` — the only difference between the two is the numFmt
 * applied to the column, not how the value itself is parsed. Excel
 * wants a real Date, not the German-formatted display string
 * lib/office/applicant-labels.ts's own formatGermanDate/formatGermanDateOnly
 * functions produce for on-screen rendering — those are for the Office UI, not for
 * a spreadsheet cell that should stay sortable/usable as a date.
 */
function toExcelDate(iso: string | null): Date | null {
  if (!iso) return null;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** weeklyHours arrives as a normalized numeric string (see applicant-detail-service.ts) — parsed back to a real number for Excel, never left as text. */
function toExcelNumber(value: string | null): number | null {
  if (value === null) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** This app's own Ja/Nein convention (lib/office/applicant-detail-labels.ts's displayBoolean) — null stays blank, never a silent "Nein". */
function toExcelYesNo(value: boolean | null): string | null {
  if (value === null) return null;
  return value ? "Ja" : "Nein";
}

type ColumnDef = { header: string; key: string; width: number; numFmt?: string };

const COLUMNS: ColumnDef[] = [
  // Applicant / identity — no stable internal applicant number exists in
  // this schema (see lib/office/export-filename.ts's own inspection
  // note); first/last name + email are the same identifying fields the
  // export filename itself already uses.
  { header: "Vorname", key: "firstName", width: 18 },
  { header: "Nachname", key: "lastName", width: 18 },
  { header: "E-Mail", key: "email", width: 28 },

  // Personal data
  { header: "Geburtsdatum", key: "dateOfBirth", width: 14, numFmt: DATE_ONLY_FORMAT },
  { header: "Geburtsort", key: "placeOfBirth", width: 18 },
  { header: "Geburtsland", key: "countryOfBirth", width: 16 },
  { header: "Staatsangehörigkeit", key: "nationality", width: 18 },
  { header: "Geschlecht", key: "gender", width: 14 },
  { header: "Familienstand", key: "maritalStatus", width: 16 },

  // Address/contact
  { header: "Straße", key: "street", width: 20 },
  { header: "Hausnummer", key: "houseNumber", width: 12 },
  { header: "Adresszusatz", key: "addressAddition", width: 18 },
  { header: "Postleitzahl", key: "postalCode", width: 12 },
  { header: "Stadt", key: "city", width: 16 },
  { header: "Land", key: "country", width: 14 },
  { header: "Telefon", key: "contactPhone", width: 16 },

  // Employment
  { header: "Aktueller Status", key: "currentStatus", width: 18 },
  { header: "Sonstiger aktueller Status", key: "otherCurrentStatus", width: 20 },
  { header: "Bevorzugte Beschäftigungsart", key: "preferredEmploymentType", width: 24 },
  { header: "Gewünschtes Startdatum", key: "desiredStartDate", width: 18, numFmt: DATE_ONLY_FORMAT },
  { header: "Wochenstunden", key: "weeklyHours", width: 14 },
  { header: "Beschäftigungspriorität", key: "employmentPriority", width: 20 },
  { header: "Nebenbeschäftigung", key: "hasSecondaryEmployment", width: 16 },
  { header: "Art der Nebenbeschäftigung", key: "secondaryEmploymentType", width: 22 },
  { header: "Sonstige Nebenbeschäftigung", key: "secondaryEmploymentOther", width: 24 },
  { header: "Ausbildungsbetrieb", key: "apprenticeshipCompanyName", width: 20 },

  // Bank/tax — the workbook stays masked (last 4 only) although the Office
  // detail page now shows both values in full; the full number is never
  // written to a file.
  { header: "Kontoinhaber", key: "accountHolder", width: 20 },
  { header: "IBAN (maskiert)", key: "ibanMasked", width: 20 },
  { header: "Steuer-ID (maskiert)", key: "taxIdMasked", width: 20 },

  // Additional information
  { header: "Versicherungsart", key: "insuranceType", width: 18 },
  { header: "Versicherungsstatus", key: "insuranceStatus", width: 18 },
  { header: "Krankenkasse/Anbieter", key: "providerName", width: 20 },
  { header: "EU-Bürger", key: "isEuCitizen", width: 12 },

  // Permit validity dates
  { header: "Aufenthaltserlaubnis gültig bis", key: "residencePermitValidUntil", width: 24, numFmt: DATE_ONLY_FORMAT },
  { header: "Arbeitserlaubnis gültig bis", key: "workPermitValidUntil", width: 22, numFmt: DATE_ONLY_FORMAT },

  // Workflow/export metadata
  { header: "Prüfstatus", key: "workflowStatus", width: 16 },
  { header: "Exportiert am", key: "exportedAt", width: 18, numFmt: DATE_TIME_FORMAT },
  { header: "Export-Datei", key: "exportedFilename", width: 36 },

  // Appended last so every earlier column keeps its position for any
  // consumer that reads the sheet by column index.
  { header: "Arbeitgeber / Ausbildungsbetrieb (Nebenbeschäftigung)", key: "secondaryEmployerName", width: 32 },
];

function toRowValues(row: MitarbeiterdatenRow): Record<string, unknown> {
  const { detail, meta } = row;
  return {
    firstName: blank(detail.firstName),
    lastName: blank(detail.lastName),
    email: detail.email,

    dateOfBirth: toExcelDate(detail.dateOfBirth),
    placeOfBirth: blank(detail.placeOfBirth),
    countryOfBirth: blank(detail.countryOfBirth),
    nationality: blank(detail.nationality),
    gender: labelOrBlank(formatGenderLabel(detail.gender)),
    maritalStatus: labelOrBlank(formatMaritalStatusLabel(detail.maritalStatus)),

    street: blank(detail.street),
    houseNumber: blank(detail.houseNumber),
    addressAddition: blank(detail.addressAddition),
    postalCode: blank(detail.postalCode),
    city: blank(detail.city),
    country: blank(detail.country),
    contactPhone: blank(detail.contactPhone),

    currentStatus: detail.currentStatus === null ? null : CURRENT_STATUS_LABELS[detail.currentStatus],
    otherCurrentStatus: blank(detail.otherCurrentStatus),
    preferredEmploymentType: labelOrBlank(formatEmploymentTypeLabel(detail.preferredEmploymentType)),
    desiredStartDate: toExcelDate(detail.desiredStartDate),
    weeklyHours: toExcelNumber(detail.weeklyHours),
    employmentPriority: labelOrBlank(formatEmploymentPriorityLabel(detail.employmentPriority)),
    hasSecondaryEmployment: toExcelYesNo(detail.hasSecondaryEmployment),
    secondaryEmploymentType: labelOrBlank(formatSecondaryEmploymentTypeLabel(detail.secondaryEmploymentType)),
    secondaryEmploymentOther: blank(detail.secondaryEmploymentOther),
    secondaryEmployerName: detail.hasSecondaryEmployment === true ? blank(detail.secondaryEmployerName) : null,
    apprenticeshipCompanyName: blank(detail.apprenticeshipCompanyName),

    accountHolder: blank(detail.accountHolder),
    ibanMasked: maskedOrBlank(maskTrailing4(detail.iban)),
    taxIdMasked: maskedOrBlank(maskTrailing4(detail.taxId)),

    insuranceType: labelOrBlank(formatInsuranceTypeLabel(detail.insuranceType)),
    insuranceStatus: labelOrBlank(formatInsuranceStatusLabel(detail.insuranceStatus)),
    providerName: blank(detail.providerName),
    isEuCitizen: toExcelYesNo(detail.isEuCitizen),

    residencePermitValidUntil: toExcelDate(detail.residencePermitValidUntil),
    workPermitValidUntil: toExcelDate(detail.workPermitValidUntil),

    // Every row in this workbook came from an applicant batch-export-service
    // already confirmed export_ready — the label is therefore constant,
    // not read back from anywhere, but still emitted per-row for a
    // self-describing sheet (Part C: "workflow/export metadata where useful").
    workflowStatus: OFFICE_WORKFLOW_STATUS_LABELS.export_ready,
    exportedAt: meta.exportedAt,
    exportedFilename: meta.exportedFilename,
  };
}

/**
 * Builds the Mitarbeiterdaten.xlsx workbook entirely in memory — one row
 * per successfully included applicant, in the same order they're passed
 * in. Never touches disk and is never persisted to Supabase Storage;
 * the returned Buffer lives only for the lifetime of the batch export
 * call, mounted at the outer ZIP's root by batch-export-service.ts.
 */
export async function buildMitarbeiterdatenWorkbookBuffer(rows: MitarbeiterdatenRow[]): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.created = new Date();

  const sheet = workbook.addWorksheet(WORKSHEET_NAME);
  sheet.columns = COLUMNS.map((column) => ({
    header: column.header,
    key: column.key,
    width: column.width,
    style: column.numFmt ? { numFmt: column.numFmt } : undefined,
  }));
  sheet.getRow(1).font = { bold: true };

  for (const row of rows) {
    sheet.addRow(toRowValues(row));
  }

  const arrayBuffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(arrayBuffer);
}
