"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useForm, useWatch, Controller } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import {
  createEmploymentSchema,
  formatIsoDateGerman,
  type EmploymentDateContext,
  type EmploymentFormValues,
} from "@/lib/onboarding/employment-schema";
import {
  CURRENT_EMPLOYMENT_TYPE_OPTIONS,
  CURRENT_STATUS_OPTIONS,
  EMPLOYER_STATUSES,
  HAS_SECONDARY_EMPLOYMENT_OPTIONS,
  SECONDARY_QUESTION_VERSION,
  SECONDARY_EMPLOYMENT_TYPE_OPTIONS,
  secondaryEmploymentTypeFallbackLabel,
  YES_NO_OPTIONS,
} from "@/lib/onboarding/employment-options";
import { priorAgencyWindowStart } from "@/lib/utils/berlin-date";
import { certificateDocumentTypeForStatus } from "@/lib/onboarding/document-requirements";
import {
  saveEmploymentAction,
  persistEmploymentCurrentStatusAction,
} from "@/app/onboarding/[resumeTokenId]/employment/actions";
import { Input } from "@/components/ui/input";
import { Select, type SelectOption } from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import { DocumentUploadRow } from "@/components/onboarding/document-upload-row";
import type { DocumentRequirementRecord } from "@/lib/applicants/document-service";
import type { ClientDocumentRecord } from "@/components/onboarding/documents-form";

// Ticket 5.13.2: shown when the silent current_status persist (below)
// fails — deliberately generic, never the action's own error string,
// which is already generic itself but this wording is specific to
// *this* failure mode (the applicant never asked for anything here, so
// "an error occurred" alone would be confusing next to a Select they
// just used).
const CERTIFICATE_PREPARE_ERROR_MESSAGE =
  "Der Dokumenten-Upload konnte nicht vorbereitet werden. Bitte versuchen Sie es erneut.";

type EmploymentFormProps = {
  resumeTokenId: string;
  initialValues: EmploymentFormValues;
  // T2: Berlin today/year from the server render (never the browser's
  // clock). The year is the one the Kurzfristige-Beschäftigung question
  // is asked for and is sent back with the save.
  dateContext: EmploymentDateContext;
  // T2: a saved short-term answer belonged to another calendar year and
  // was therefore not prefilled.
  shortTermAnswerStale: boolean;
  // A stored Nebenbeschäftigung "Ja" from before the question was reworded: it is not prefilled and has to be
  // answered again ("Üben Sie aktuell eine Nebenbeschäftigung aus?").
  secondaryReconfirmationNeeded: boolean;
  // T2: a saved Vorbeschäftigung "Ja" period no longer overlaps the
  // rolling 18-month window.
  priorAgencyOutsideWindow: boolean;
  // Optional school/university certificate upload (Ticket 5.11.4) —
  // reuses the exact same secure document-upload architecture as the
  // Documents page (DocumentUploadRow itself, unmodified, plus the same
  // Server Actions it already calls). `certificateRequirement` reflects
  // the applicant's last *saved* current_status, not whatever the form
  // currently has selected client-side — see the render logic below for
  // why that distinction matters.
  certificateRequirement: DocumentRequirementRecord | null;
  certificateDocuments: ClientDocumentRecord[];
  certificateLoadFailed: boolean;
  certificateReadOnly: boolean;
};

// Same fallback strategy as PersonalDataForm's Select options (duplicated
// locally rather than imported, since Personal Data's files are out of
// scope for this ticket): a stored value outside the current canonical
// list is never hidden — it's shown as a clearly-labeled fallback option
// so the applicant sees their existing data. Saving without picking a
// supported value is still rejected by employmentSchema.
function withUnknownValueFallback<T extends { value: string; label: string }>(
  options: T[],
  currentValue: string,
  buildFallback: (value: string) => T,
): T[] {
  if (!currentValue || options.some((option) => option.value === currentValue)) {
    return options;
  }
  return [buildFallback(currentValue), ...options];
}

function fallbackSelectOption(value: string): SelectOption {
  return { value, label: `${value} (gespeicherter Wert)` };
}

export function EmploymentForm({
  resumeTokenId,
  initialValues,
  dateContext,
  shortTermAnswerStale,
  secondaryReconfirmationNeeded,
  priorAgencyOutsideWindow,
  certificateRequirement,
  certificateDocuments,
  certificateLoadFailed,
  certificateReadOnly,
}: EmploymentFormProps) {
  const router = useRouter();
  const [serverError, setServerError] = useState<string | null>(null);
  // T2: set when a save was refused because the calendar year changed
  // while the form was open (P0006/year_changed). The short-term answer
  // is cleared and the page refreshed, so the question re-renders for
  // the new year and must be answered again.
  const [shortTermYearChanged, setShortTermYearChanged] = useState(false);

  // Rebuilt whenever the server-rendered date context changes (e.g. after
  // router.refresh() at New Year); react-hook-form reads the latest
  // resolver on every validation.
  const employmentSchema = useMemo(() => createEmploymentSchema(dateContext), [dateContext]);
  const windowStartLabel = formatIsoDateGerman(priorAgencyWindowStart(dateContext.today));

  const currentStatusOptions = useMemo(
    () =>
      withUnknownValueFallback(
        CURRENT_STATUS_OPTIONS,
        initialValues.currentStatus,
        fallbackSelectOption,
      ),
    [initialValues.currentStatus],
  );
  const hasSecondaryEmploymentOptions = useMemo(
    () =>
      withUnknownValueFallback(
        HAS_SECONDARY_EMPLOYMENT_OPTIONS,
        initialValues.hasSecondaryEmployment,
        fallbackSelectOption,
      ),
    [initialValues.hasSecondaryEmployment],
  );
  const secondaryEmploymentTypeOptions = useMemo(
    () =>
      withUnknownValueFallback(
        SECONDARY_EMPLOYMENT_TYPE_OPTIONS,
        initialValues.secondaryEmploymentType,
        (value) => ({ value, label: secondaryEmploymentTypeFallbackLabel(value) }),
      ),
    [initialValues.secondaryEmploymentType],
  );
  const currentEmploymentTypeOptions = useMemo(
    () =>
      withUnknownValueFallback(
        CURRENT_EMPLOYMENT_TYPE_OPTIONS,
        initialValues.currentEmploymentType,
        fallbackSelectOption,
      ),
    [initialValues.currentEmploymentType],
  );

  const {
    register,
    control,
    handleSubmit,
    setValue,
    formState: { errors, isSubmitting },
  } = useForm<EmploymentFormValues>({
    resolver: zodResolver(employmentSchema),
    defaultValues: initialValues,
  });

  const currentStatus = useWatch({ control, name: "currentStatus" });
  const hasSecondaryEmployment = useWatch({ control, name: "hasSecondaryEmployment" });
  const secondaryEmploymentType = useWatch({ control, name: "secondaryEmploymentType" });
  const hadTempAgencyEmployment18m = useWatch({ control, name: "hadTempAgencyEmployment18m" });
  const hadShortTermEmploymentThisYear = useWatch({
    control,
    name: "hadShortTermEmploymentThisYear",
  });

  const showOtherCurrentStatus = currentStatus === "other";
  const showApprenticeshipCompanyName = currentStatus === "apprentice";
  const showSecondaryEmploymentType = hasSecondaryEmployment === "yes";
  const showSecondaryEmploymentOther =
    showSecondaryEmploymentType && secondaryEmploymentType === "other";
  // Visible exactly while a Nebenbeschäftigung with a selected type is
  // answered; independent of currentEmployerName/apprenticeshipCompanyName.
  const showSecondaryEmployerName =
    showSecondaryEmploymentType && (secondaryEmploymentType ?? "") !== "";
  const showCurrentEmployerName = EMPLOYER_STATUSES.has(currentStatus ?? "");
  const showCurrentEmploymentType = currentStatus === "employed";
  const showPriorAgencyDetails = hadTempAgencyEmployment18m === "yes";
  const showShortTermEmploymentDays = hadShortTermEmploymentThisYear === "yes";

  // Derived from the form's *live* currentStatus selection, independent
  // of what was last saved. school_student/university_student only —
  // every other status (including an unanswered field) shows no
  // certificate section at all.
  const desiredCertificateDocumentType = certificateDocumentTypeForStatus(currentStatus ?? null);

  // certificateRequirement reflects the last-*saved* status (see this
  // component's prop comment) — right after the applicant switches
  // status client-side but before the effect below finishes persisting
  // it, the server hasn't re-seeded the new requirement yet, so the two
  // can briefly disagree. Rather than fabricate a requirement id
  // client-side, the upload only ever renders once the server-loaded
  // requirement actually matches the currently selected status;
  // otherwise a brief "preparing" note is shown instead (see the effect
  // below, which is what closes that gap automatically).
  const certificateUploadReady =
    certificateRequirement !== null &&
    certificateRequirement.documentType === desiredCertificateDocumentType;

  // Ticket 5.13.2: records which attempt (document type + retry
  // generation) the silent current_status persist below last failed
  // for. Deriving certificatePersistFailed by comparing this against
  // the *current* desiredCertificateDocumentType/certificateRetryNonce
  // — rather than imperatively resetting a plain boolean at the start
  // of the effect — means a new status or a retry click automatically
  // stops showing the old failure the instant either changes, with no
  // separate reset call needed (and no synchronous setState in the
  // effect body, which react-hooks/set-state-in-effect flags for good
  // reason: it can cascade renders).
  const [failedCertificateAttempt, setFailedCertificateAttempt] = useState<{
    documentType: string;
    retryNonce: number;
  } | null>(null);
  const [certificateRetryNonce, setCertificateRetryNonce] = useState(0);
  const certificatePersistFailed =
    failedCertificateAttempt !== null &&
    failedCertificateAttempt.documentType === desiredCertificateDocumentType &&
    failedCertificateAttempt.retryNonce === certificateRetryNonce;

  // Ticket 5.13.1: the certificate upload card must appear immediately
  // after the applicant selects school_student/university_student, not
  // only after "Speichern und weiter" — but it can only be functionally
  // real once a server-seeded applicant_document_requirements row
  // exists, which seed_applicant_document_requirements only ever
  // derives from the *persisted* current_status. So the moment the
  // live selection needs a certificate and the last-saved requirement
  // doesn't match it yet, silently persist just current_status (via
  // persistEmploymentCurrentStatusAction — deliberately not the full
  // saveEmploymentAction, which would reject this with P0004 since the
  // rest of the form may still be unanswered) and then router.refresh()
  // to pull the freshly seeded requirement back down as a prop.
  // router.refresh() re-runs this Server Component page; it does not
  // reset any field the applicant has already typed into, since
  // react-hook-form's own state isn't tied to the initialValues prop
  // after mount. Skipped once certificateUploadReady is true (nothing
  // to do) or certificateLoadFailed is true (a load failure elsewhere
  // on the page can't be fixed by retrying this persist).
  //
  // The `cancelled` flag (not a ref that survives remounts) is
  // deliberate: Next.js runs client components under React
  // StrictMode in development, which intentionally mounts, cleans up,
  // and re-mounts every effect once as a resilience check. A guard
  // that persisted across that cycle would let the *first* (discarded)
  // mount's in-flight call block the *second* (real, lasting) mount
  // from ever completing its own call — silently breaking exactly the
  // production dev-mode case this is meant to work in. Persisting the
  // same status twice (once from the discarded mount, once for real)
  // is harmless: the RPC is a plain idempotent overwrite. The same
  // `cancelled` check on the failure branch below is what prevents a
  // *stale* response — e.g. one still in flight for a status the
  // applicant has since switched away from — from painting an error
  // for whatever status is now selected; only the response belonging
  // to the still-current effect run is ever allowed to update state.
  //
  // certificateRetryNonce (Ticket 5.13.2) exists purely so the visible
  // "Erneut versuchen" button can force a fresh attempt at the *same*
  // status after a failure: every other dependency here already has
  // its current value, so without a dedicated counter to bump there
  // would be nothing to change to make the effect re-run — re-picking
  // the same <select> option is not guaranteed to fire a change event,
  // so that can't be relied on as the retry mechanism.
  useEffect(() => {
    if (!desiredCertificateDocumentType) return;
    if (certificateUploadReady) return;
    if (certificateLoadFailed) return;

    let cancelled = false;
    const attemptDocumentType = desiredCertificateDocumentType;
    const attemptRetryNonce = certificateRetryNonce;

    void (async () => {
      const result = await persistEmploymentCurrentStatusAction(
        resumeTokenId,
        currentStatus ?? "",
      );
      if (cancelled) return;
      if (result?.success) {
        router.refresh();
      } else {
        setFailedCertificateAttempt({ documentType: attemptDocumentType, retryNonce: attemptRetryNonce });
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    desiredCertificateDocumentType,
    certificateUploadReady,
    certificateLoadFailed,
    currentStatus,
    resumeTokenId,
    router,
    certificateRetryNonce,
  ]);

  // react-hook-form keeps a field's value in form state even after its
  // input unmounts (no shouldUnregister), so switching away from
  // "other" would otherwise silently resubmit a stale explanation.
  // Clearing it here is what makes toEmploymentPayload's "" -> null
  // conversion actually apply once the field is hidden.
  useEffect(() => {
    if (!showOtherCurrentStatus) {
      setValue("otherCurrentStatus", "", { shouldValidate: false });
    }
  }, [showOtherCurrentStatus, setValue]);

  // Same stale-value concern as otherCurrentStatus above, for the
  // apprentice-only company name.
  useEffect(() => {
    if (!showApprenticeshipCompanyName) {
      setValue("apprenticeshipCompanyName", "", { shouldValidate: false });
    }
  }, [showApprenticeshipCompanyName, setValue]);

  // Same stale-value concern, for the secondary-employment type — also
  // covers the case where hasSecondaryEmployment flips from "yes" back
  // to "no" (or is left unanswered again).
  useEffect(() => {
    if (!showSecondaryEmploymentType) {
      setValue("secondaryEmploymentType", "", { shouldValidate: false });
    }
  }, [showSecondaryEmploymentType, setValue]);

  // Same stale-value concern, for the "Sonstiges" free-text
  // explanation — covers both switching the type away from "other" and
  // hiding the whole secondary-employment block.
  useEffect(() => {
    if (!showSecondaryEmploymentOther) {
      setValue("secondaryEmploymentOther", "", { shouldValidate: false });
    }
  }, [showSecondaryEmploymentOther, setValue]);

  // Same stale-value concern, for the employer / training company of the
  // Nebenbeschäftigung. Switching between supported types keeps the entered
  // name (the field stays visible); answering "Nein" or clearing the type
  // clears it. The payload and update_employment_v2 enforce this as well.
  useEffect(() => {
    if (!showSecondaryEmployerName) {
      setValue("secondaryEmployerName", "", { shouldValidate: false });
    }
  }, [showSecondaryEmployerName, setValue]);

  // T2 — same stale-value concern for the employer (only employed /
  // working_student), the Beschäftigungsumfang (only employed), the
  // Vorbeschäftigung details (only "Ja") and the short-term days (only
  // "Ja"). "Nein" therefore always clears the conditional details.
  useEffect(() => {
    if (!showCurrentEmployerName) {
      setValue("currentEmployerName", "", { shouldValidate: false });
    }
  }, [showCurrentEmployerName, setValue]);

  useEffect(() => {
    if (!showCurrentEmploymentType) {
      setValue("currentEmploymentType", "", { shouldValidate: false });
    }
  }, [showCurrentEmploymentType, setValue]);

  useEffect(() => {
    if (!showPriorAgencyDetails) {
      setValue("priorAgencyEmployerName", "", { shouldValidate: false });
      setValue("priorAgencyFrom", "", { shouldValidate: false });
      setValue("priorAgencyTo", "", { shouldValidate: false });
      setValue("priorAgencyClientName", "", { shouldValidate: false });
    }
  }, [showPriorAgencyDetails, setValue]);

  useEffect(() => {
    if (!showShortTermEmploymentDays) {
      setValue("shortTermEmploymentDays", "", { shouldValidate: false });
    }
  }, [showShortTermEmploymentDays, setValue]);

  const onSubmit = async (data: EmploymentFormValues) => {
    setServerError(null);
    const result = await saveEmploymentAction(resumeTokenId, data, dateContext.year, SECONDARY_QUESTION_VERSION);
    if (!result.success) {
      setServerError(result.error);
      if (result.code === "year_changed") {
        // Never carry the previous year's Ja/Nein over to the new year:
        // clear it, and refresh so the question (and the date rules)
        // re-render for the current Berlin year.
        setValue("hadShortTermEmploymentThisYear", "", { shouldValidate: false });
        setValue("shortTermEmploymentDays", "", { shouldValidate: false });
        setShortTermYearChanged(true);
        router.refresh();
      }
      return;
    }
    router.push(`/onboarding/${resumeTokenId}/bank-tax`);
  };

  return (
    <form onSubmit={handleSubmit(onSubmit)} className="flex flex-col gap-5" noValidate>
      <h1 className="text-xl font-bold text-brand-charcoal sm:text-2xl">
        Beschäftigungsangaben
      </h1>

      <p className="text-sm text-brand-muted">
        Ihre aktuelle Haupttätigkeit – zum Beispiel Hauptbeschäftigung, Werkstudent, Studium oder
        Ausbildung.
      </p>

      <Controller
        control={control}
        name="currentStatus"
        render={({ field, fieldState }) => (
          <Select
            label="Aktueller Status"
            placeholder="Bitte wählen"
            required
            options={currentStatusOptions}
            error={fieldState.error?.message}
            disabled={isSubmitting}
            {...field}
          />
        )}
      />

      {showOtherCurrentStatus && (
        <Input
          label="Sonstiger Status"
          required
          error={errors.otherCurrentStatus?.message}
          disabled={isSubmitting}
          {...register("otherCurrentStatus")}
        />
      )}

      {showCurrentEmployerName && (
        <Input
          label="Name des Arbeitgebers"
          required
          error={errors.currentEmployerName?.message}
          disabled={isSubmitting}
          {...register("currentEmployerName")}
        />
      )}

      {showCurrentEmploymentType && (
        <Controller
          control={control}
          name="currentEmploymentType"
          render={({ field, fieldState }) => (
            <Select
              label="Beschäftigungsumfang"
              placeholder="Bitte wählen"
              required
              options={currentEmploymentTypeOptions}
              error={fieldState.error?.message}
              disabled={isSubmitting}
              {...field}
            />
          )}
        />
      )}

      {showApprenticeshipCompanyName && (
        <Input
          label="Name des Ausbildungsbetriebs"
          required
          error={errors.apprenticeshipCompanyName?.message}
          disabled={isSubmitting}
          {...register("apprenticeshipCompanyName")}
        />
      )}

      {desiredCertificateDocumentType && (
        <>
          {certificateLoadFailed ? (
            <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">
              Der Upload ist aktuell nicht verfügbar. Bitte versuchen Sie es später erneut.
            </p>
          ) : certificateUploadReady && certificateRequirement ? (
            <DocumentUploadRow
              resumeTokenId={resumeTokenId}
              requirement={certificateRequirement}
              activeDocuments={certificateDocuments}
              onDocumentsChanged={() => router.refresh()}
              readOnly={certificateReadOnly}
            />
          ) : certificatePersistFailed ? (
            <div className="flex flex-col items-start gap-2 rounded-lg bg-red-50 px-3 py-2">
              <p role="alert" className="text-sm text-red-600">
                {CERTIFICATE_PREPARE_ERROR_MESSAGE}
              </p>
              <Button
                type="button"
                variant="secondary"
                className="px-3 py-1.5 text-xs"
                onClick={() => setCertificateRetryNonce((nonce) => nonce + 1)}
              >
                Erneut versuchen
              </Button>
            </div>
          ) : (
            <p className="rounded-lg bg-brand-bg-secondary px-3 py-2 text-sm text-brand-muted">
              Der Upload wird vorbereitet …
            </p>
          )}
        </>
      )}

      <Input
        label="Frühestmöglicher Eintrittstermin"
        type="date"
        error={errors.desiredStartDate?.message}
        disabled={isSubmitting}
        {...register("desiredStartDate")}
      />

      <h2 className="text-base font-semibold text-brand-charcoal">Aktuelle Nebenbeschäftigung</h2>
      <p className="-mt-3 text-sm text-brand-muted">
        Eine zusätzliche Beschäftigung, die Sie derzeit neben Ihrer aktuellen Tätigkeit ausüben.
      </p>

      {secondaryReconfirmationNeeded && hasSecondaryEmployment === "" && (
        <p role="status" className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">
          Wir haben diese Frage präzisiert. Bitte beantworten Sie sie neu: Gemeint ist nur eine
          zusätzliche Beschäftigung neben Ihrer aktuellen Tätigkeit, nicht Ihre Haupttätigkeit.
        </p>
      )}

      <Controller
        control={control}
        name="hasSecondaryEmployment"
        render={({ field, fieldState }) => (
          <Select
            label="Üben Sie aktuell eine Nebenbeschäftigung aus?"
            placeholder="Bitte wählen"
            required
            options={hasSecondaryEmploymentOptions}
            error={fieldState.error?.message}
            disabled={isSubmitting}
            {...field}
          />
        )}
      />

      {showSecondaryEmploymentType && (
        <Controller
          control={control}
          name="secondaryEmploymentType"
          render={({ field, fieldState }) => (
            <Select
              label="Art der bestehenden Beschäftigung"
              placeholder="Bitte wählen"
              required
              options={secondaryEmploymentTypeOptions}
              error={fieldState.error?.message}
              disabled={isSubmitting}
              {...field}
            />
          )}
        />
      )}

      {showSecondaryEmploymentOther && (
        <Input
          label="Sonstige Beschäftigungsart"
          required
          error={errors.secondaryEmploymentOther?.message}
          disabled={isSubmitting}
          {...register("secondaryEmploymentOther")}
        />
      )}

      {showSecondaryEmployerName && (
        <Input
          label="Name des Arbeitgebers / Ausbildungsbetriebs"
          required
          error={errors.secondaryEmployerName?.message}
          disabled={isSubmitting}
          {...register("secondaryEmployerName")}
        />
      )}

      <h2 className="text-base font-semibold text-brand-charcoal">
        Vorbeschäftigung über einen Personaldienstleister
      </h2>
      <p className="-mt-3 text-sm text-brand-muted">
        Maßgeblich ist der Zeitraum der letzten 18 Monate, also seit dem {windowStartLabel}.
      </p>

      <Controller
        control={control}
        name="hadTempAgencyEmployment18m"
        render={({ field, fieldState }) => (
          <Select
            label="Waren Sie in den letzten 18 Monaten über ein Personaldienstleistungsunternehmen (Zeitarbeit) beschäftigt?"
            placeholder="Bitte wählen"
            required
            options={YES_NO_OPTIONS}
            error={fieldState.error?.message}
            disabled={isSubmitting}
            {...field}
          />
        )}
      />

      {showPriorAgencyDetails && (
        <>
          {priorAgencyOutsideWindow && (
            <p role="status" className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">
              Der maßgebliche Zeitraum der letzten 18 Monate hat sich seit Ihrer letzten Angabe
              verschoben und beginnt jetzt am {windowStartLabel}. Ihr gespeicherter Zeitraum liegt
              davor. Bitte prüfen und aktualisieren Sie Ihre Angabe.
            </p>
          )}

          <Input
            label="Name des Personaldienstleistungsunternehmens"
            required
            error={errors.priorAgencyEmployerName?.message}
            disabled={isSubmitting}
            {...register("priorAgencyEmployerName")}
          />

          <Input
            label="Beschäftigt von"
            type="date"
            required
            max={dateContext.today}
            error={errors.priorAgencyFrom?.message}
            disabled={isSubmitting}
            {...register("priorAgencyFrom")}
          />

          <Input
            label="Beschäftigt bis"
            type="date"
            required
            max={dateContext.today}
            error={errors.priorAgencyTo?.message}
            disabled={isSubmitting}
            {...register("priorAgencyTo")}
          />

          <Input
            label="Kunde / Einsatzbetrieb"
            required
            error={errors.priorAgencyClientName?.message}
            disabled={isSubmitting}
            {...register("priorAgencyClientName")}
          />
        </>
      )}

      <h2 className="text-base font-semibold text-brand-charcoal">
        Kurzfristige Beschäftigung im Jahr {dateContext.year}
      </h2>
      <p className="-mt-3 text-sm text-brand-muted">
        Unabhängig von Ihrer Angabe zur Nebenbeschäftigung: Gemeint sind alle kurzfristigen
        Beschäftigungen im Kalenderjahr {dateContext.year}, auch bereits beendete.
      </p>

      {(shortTermAnswerStale || shortTermYearChanged) && (
        <p role="status" className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">
          Ihre bisherige Angabe bezog sich auf ein vorheriges Kalenderjahr. Bitte beantworten Sie
          die Frage für das Jahr {dateContext.year} neu.
        </p>
      )}

      <Controller
        control={control}
        name="hadShortTermEmploymentThisYear"
        render={({ field, fieldState }) => (
          <Select
            label={`Waren Sie im Jahr ${dateContext.year} bereits kurzfristig beschäftigt?`}
            placeholder="Bitte wählen"
            required
            options={YES_NO_OPTIONS}
            error={fieldState.error?.message}
            disabled={isSubmitting}
            {...field}
          />
        )}
      />

      {showShortTermEmploymentDays && (
        <Input
          label={`Wie viele Tage waren Sie im Jahr ${dateContext.year} bereits kurzfristig beschäftigt?`}
          inputMode="numeric"
          required
          error={errors.shortTermEmploymentDays?.message}
          disabled={isSubmitting}
          {...register("shortTermEmploymentDays")}
        />
      )}

      {serverError && (
        <p role="alert" className="text-sm text-red-600">
          {serverError}
        </p>
      )}

      <div className="mt-2 flex flex-col-reverse gap-3 sm:flex-row sm:items-center sm:justify-between">
        <Link
          href={`/onboarding/${resumeTokenId}/address`}
          className="text-center text-sm font-medium text-brand-pink outline-none hover:text-brand-pink-hover focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-2"
        >
          Zurück
        </Link>
        <Button type="submit" disabled={isSubmitting} className="w-full sm:w-auto">
          Speichern und weiter
        </Button>
      </div>
    </form>
  );
}
