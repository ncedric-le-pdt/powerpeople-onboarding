import type { ReactNode } from "react";
import { DetailSection } from "@/components/office/detail-section";
import { DetailRow } from "@/components/office/detail-row";
import {
  displayBoolean,
  displaySecondaryEmployment,
  displayValue,
  formatCurrentEmploymentTypeLabel,
  formatDetailCurrentStatusLabel,
  formatGermanDateOnly,
  formatSecondaryEmploymentTypeLabel,
  NOT_SPECIFIED_LABEL,
} from "@/lib/office/applicant-detail-labels";
import type { OfficeApplicantDetail } from "@/lib/office/applicant-detail-service";

type ApplicantEmploymentSectionProps = {
  detail: OfficeApplicantDetail;
  /** Staff Bearbeiten control, rendered next to the heading. */
  headerAction?: ReactNode;
};

/**
 * Kurzfristige Beschäftigung is always labelled with the STORED calendar
 * year (same rule as the applicant's own Review page), never the current
 * one — an answer given for a previous year must not read as this year's.
 * An unanswered question (NULL, e.g. every pre-T2 applicant) has no year,
 * so none is invented.
 */
function shortTermEmploymentRow(detail: OfficeApplicantDetail): { label: string; value: string } {
  const answer = detail.hadShortTermEmploymentThisYear;
  const year = detail.shortTermEmploymentYear;
  const label = year === null ? "Kurzfristige Beschäftigung" : `Kurzfristige Beschäftigung im Jahr ${year}`;

  if (answer === null) return { label, value: NOT_SPECIFIED_LABEL };
  if (answer && detail.shortTermEmploymentDays !== null) {
    const days = detail.shortTermEmploymentDays;
    return { label, value: `Ja, ${days} ${days === 1 ? "Tag" : "Tage"}` };
  }
  return { label, value: displayBoolean(answer) };
}

// Display-only (T3): every value is shown exactly as stored. Nothing here
// re-evaluates T2's rules (e.g. the rolling 18-month Personaldienstleister
// window) — that stays with the applicant flow.
//
// Aktueller Status uses the detail-only label (employed →
// "Hauptbeschäftigung"); the Office list and XLSX keep CURRENT_STATUS_LABELS.
// The legacy preferred_employment_type ("Art der Beschäftigung"),
// weekly_hours and employment_priority are deliberately NOT rendered here:
// the first conflicts with Beschäftigungsumfang, the other two were
// already hidden. All three stay on OfficeApplicantDetail for the XLSX
// export.
//
// T2 questions that apply but are NULL (applicants who answered the
// Employment step before T2 — never backfilled) render "Nicht angegeben".
export function ApplicantEmploymentSection({ detail, headerAction }: ApplicantEmploymentSectionProps) {
  const hasEmployer = detail.currentStatus === "employed" || detail.currentStatus === "working_student";
  const shortTerm = shortTermEmploymentRow(detail);

  return (
    <DetailSection title="Beschäftigung" headerAction={headerAction}>
      <DetailRow label="Aktueller Status" value={formatDetailCurrentStatusLabel(detail.currentStatus)} />
      {detail.currentStatus === "other" && (
        <DetailRow label="Sonstiger Status" value={displayValue(detail.otherCurrentStatus)} />
      )}
      {hasEmployer && <DetailRow label="Arbeitgeber" value={displayValue(detail.currentEmployerName)} />}
      {detail.currentStatus === "employed" && (
        <DetailRow
          label="Beschäftigungsumfang"
          value={formatCurrentEmploymentTypeLabel(detail.currentEmploymentType)}
        />
      )}
      {detail.currentStatus === "apprentice" && (
        <DetailRow label="Ausbildungsbetrieb" value={displayValue(detail.apprenticeshipCompanyName)} />
      )}
      <DetailRow
        label="Aktuelle Nebenbeschäftigung"
        value={displaySecondaryEmployment(detail.hasSecondaryEmployment, detail.secondaryEmploymentConfirmedAt)}
      />
      {detail.hasSecondaryEmployment === true && (
        <DetailRow
          label="Art der Nebenbeschäftigung"
          value={formatSecondaryEmploymentTypeLabel(detail.secondaryEmploymentType)}
        />
      )}
      {detail.hasSecondaryEmployment === true && detail.secondaryEmploymentType === "other" && (
        <DetailRow label="Sonstige Nebenbeschäftigung" value={displayValue(detail.secondaryEmploymentOther)} />
      )}
      {detail.hasSecondaryEmployment === true && detail.secondaryEmploymentType !== null && (
        <DetailRow
          label="Arbeitgeber / Ausbildungsbetrieb (Nebenbeschäftigung)"
          value={displayValue(detail.secondaryEmployerName)}
        />
      )}
      <DetailRow
        label="Vorbeschäftigung über Personaldienstleister (letzte 18 Monate)"
        value={displayBoolean(detail.hadTempAgencyEmployment18m)}
      />
      {detail.hadTempAgencyEmployment18m === true && (
        <>
          <DetailRow
            label="Personaldienstleister (Arbeitgeber)"
            value={displayValue(detail.priorAgencyEmployerName)}
          />
          <DetailRow label="Von" value={formatGermanDateOnly(detail.priorAgencyFrom)} />
          <DetailRow label="Bis" value={formatGermanDateOnly(detail.priorAgencyTo)} />
          <DetailRow label="Kunde / Einsatzbetrieb" value={displayValue(detail.priorAgencyClientName)} />
        </>
      )}
      <DetailRow label={shortTerm.label} value={shortTerm.value} />
      <DetailRow label="Frühestmöglicher Eintrittstermin" value={formatGermanDateOnly(detail.desiredStartDate)} />
    </DetailSection>
  );
}
