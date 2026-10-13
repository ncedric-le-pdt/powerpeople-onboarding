import type { ReactNode } from "react";
import {
  displayBoolean,
  displayValue,
  formatCurrentEmploymentTypeLabel,
  formatDetailCurrentStatusLabel,
  formatGermanDateOnly,
  formatInsuranceStatusLabel,
  formatInsuranceTypeLabel,
  formatSecondaryEmploymentTypeLabel,
  NOT_SPECIFIED_LABEL,
} from "@/lib/office/applicant-detail-labels";
import type { LohnApplicantProfile } from "@/lib/lohn/applicant-profile-service";
import type { LohnApplicantBank } from "@/lib/lohn/applicant-bank-service";
import { bankNameLabel, bicLabel } from "@/lib/bank/types";
import { resolveBankView } from "@/lib/bank/resolve";
import { formatIbanForDisplay } from "@/lib/utils/iban";
import type { StaffEditRenderer } from "@/components/staff-edit/renderer";
import type { StaffSection } from "@/lib/staff-edit/field-registry";

type LohnApplicantProfileProps = {
  profile: LohnApplicantProfile;
  /** BANK-02: account holder, IBAN and bank identification; null when it could not be loaded. */
  bank?: LohnApplicantBank | null;
  /** Staff Bearbeiten for the cards that map to an editable section. */
  edit?: StaffEditRenderer;
};

function ProfileCard({
  id,
  title,
  children,
  section,
  edit,
}: {
  id: string;
  title: string;
  children: ReactNode;
  section?: StaffSection;
  edit?: StaffEditRenderer;
}) {
  const card = (
    <section
      aria-labelledby={`lohn-profile-${id}`}
      className="flex flex-col gap-3 rounded-xl border border-brand-border bg-white p-4 sm:p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id={`lohn-profile-${id}`} className="text-base font-semibold text-brand-charcoal">
          {title}
        </h3>
        {edit && section ? edit.action : null}
      </div>
      <dl className="divide-y divide-brand-border text-sm">{children}</dl>
    </section>
  );
  return edit && section ? edit.wrap(section, card) : card;
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-col gap-0.5 py-1.5 sm:flex-row sm:gap-3">
      <dt className="text-brand-muted sm:w-1/3 sm:shrink-0">{label}</dt>
      <dd className="min-w-0 break-words text-brand-charcoal">{value}</dd>
    </div>
  );
}

/**
 * Kurzfristige Beschäftigung is labelled with the STORED calendar year,
 * never the current one; an unanswered question (NULL) has no year, so
 * none is invented.
 */
function shortTermEmploymentRow(profile: LohnApplicantProfile): { label: string; value: string } {
  const answer = profile.hadShortTermEmploymentThisYear;
  const year = profile.shortTermEmploymentYear;
  const label = year === null ? "Kurzfristige Beschäftigung" : `Kurzfristige Beschäftigung im Jahr ${year}`;

  if (answer === null) return { label, value: NOT_SPECIFIED_LABEL };
  if (answer && profile.shortTermEmploymentDays !== null) {
    const days = profile.shortTermEmploymentDays;
    return { label, value: `Ja, ${days} ${days === 1 ? "Tag" : "Tage"}` };
  }
  return { label, value: displayBoolean(answer) };
}

// Server Component only: the full Steuer-ID and Sozialversicherungsnummer
// are rendered here and never passed to client code.
//
// Display only — every value exactly as stored, with the same row rules
// as the applicant flow and the Office detail page (T3): conditional rows
// appear only when their parent answer applies, so a stale child value is
// never shown; NULL ("not answered", e.g. applicants from before T2, never
// backfilled) reads "Nicht angegeben", never "Nein". Nothing re-evaluates
// T2 rules (18-month window, permit expiry).
//
// Arbeitserlaubnis gültig bis is deliberately not repeated here: it is
// part of the Zvoove export and, for non-EU applicants, already shown
// under Exportierte Daten (an EU applicant has no Aufenthalt information
// anywhere on this page).
export function LohnApplicantProfileSection({ profile, bank = null, edit }: LohnApplicantProfileProps) {
  const status = profile.currentStatus;
  const hasEmployer = status === "employed" || status === "working_student";
  const shortTerm = shortTermEmploymentRow(profile);
  const bankView = bank ? resolveBankView(bank.iban, bank.bankIdentification) : null;

  return (
    <section className="flex flex-col gap-3" aria-labelledby="lohn-profile-heading">
      <div className="flex flex-col gap-1">
        <h2 id="lohn-profile-heading" className="text-base font-semibold text-brand-charcoal">
          Weitere Angaben aus PowerPeople
        </h2>
        <p className="text-sm text-brand-muted">
          Zusätzliche Angaben aus PowerPeople, die nicht Teil der oben dargestellten Zvoove-Exportdaten sind.
        </p>
      </div>

      <div className="flex flex-col gap-4">
        {profile.isEuCitizen === false && (
          <ProfileCard id="residence" title="Aufenthalt" section="residence" edit={edit}>
            <Row
              label="Aufenthaltstitel gültig bis"
              value={formatGermanDateOnly(profile.residencePermitValidUntil)}
            />
          </ProfileCard>
        )}

        <ProfileCard id="employment" title="Beschäftigung" section="employment" edit={edit}>
          <Row label="Aktueller Status" value={formatDetailCurrentStatusLabel(status)} />
          {status === "other" && <Row label="Sonstiger Status" value={displayValue(profile.otherCurrentStatus)} />}
          {hasEmployer && <Row label="Arbeitgeber" value={displayValue(profile.currentEmployerName)} />}
          {status === "employed" && (
            <Row
              label="Beschäftigungsumfang"
              value={formatCurrentEmploymentTypeLabel(profile.currentEmploymentType)}
            />
          )}
          {status === "apprentice" && (
            <Row label="Ausbildungsbetrieb" value={displayValue(profile.apprenticeshipCompanyName)} />
          )}
          <Row label="Nebenbeschäftigung" value={displayBoolean(profile.hasSecondaryEmployment)} />
          {profile.hasSecondaryEmployment === true && (
            <Row
              label="Art der Nebenbeschäftigung"
              value={formatSecondaryEmploymentTypeLabel(profile.secondaryEmploymentType)}
            />
          )}
          {profile.hasSecondaryEmployment === true && profile.secondaryEmploymentType === "other" && (
            <Row label="Sonstige Nebenbeschäftigung" value={displayValue(profile.secondaryEmploymentOther)} />
          )}
          {profile.hasSecondaryEmployment === true && profile.secondaryEmploymentType !== null && (
            <Row
              label="Arbeitgeber / Ausbildungsbetrieb (Nebenbeschäftigung)"
              value={displayValue(profile.secondaryEmployerName)}
            />
          )}
          <Row
            label="Vorbeschäftigung über Personaldienstleister (letzte 18 Monate)"
            value={displayBoolean(profile.hadTempAgencyEmployment18m)}
          />
          {profile.hadTempAgencyEmployment18m === true && (
            <>
              <Row label="Arbeitgeber (Personaldienstleister)" value={displayValue(profile.priorAgencyEmployerName)} />
              <Row label="Von" value={formatGermanDateOnly(profile.priorAgencyFrom)} />
              <Row label="Bis" value={formatGermanDateOnly(profile.priorAgencyTo)} />
              <Row label="Kunde / Einsatzbetrieb" value={displayValue(profile.priorAgencyClientName)} />
            </>
          )}
          <Row label={shortTerm.label} value={shortTerm.value} />
          <Row label="Frühestmöglicher Eintrittstermin" value={formatGermanDateOnly(profile.desiredStartDate)} />
        </ProfileCard>

        {bank && bankView && (
          // Read-only here: the IBAN and the account holder are corrected through Bearbeiten in the
          // "Bankverbindung" comparison card above (same staff correction, same Lohn-after-export rule);
          // a second Bearbeiten for the same section would duplicate it.
          <ProfileCard id="bank" title="Bank">
            <Row label="Kontoinhaber" value={displayValue(bank.accountHolder)} />
            <Row label="IBAN" value={displayValue(formatIbanForDisplay(bank.iban))} />
            <Row label="Bankname" value={bankNameLabel(bankView)} />
            <Row label="BIC" value={bicLabel(bankView)} />
          </ProfileCard>
        )}

        <ProfileCard id="tax" title="Steuer" section="tax" edit={edit}>
          <Row label="Steuer-ID" value={displayValue(profile.taxId)} />
        </ProfileCard>

        <ProfileCard id="social-insurance" title="Versicherung" section="insurance" edit={edit}>
          <Row label="Sozialversicherungsnummer" value={displayValue(profile.socialSecurityNumber)} />
          <Row label="Versicherungsart" value={formatInsuranceTypeLabel(profile.insuranceType)} />
          <Row label="Versicherungsstatus" value={formatInsuranceStatusLabel(profile.insuranceStatus)} />
          <Row label="Krankenkasse" value={displayValue(profile.providerName)} />
        </ProfileCard>
      </div>
    </section>
  );
}
