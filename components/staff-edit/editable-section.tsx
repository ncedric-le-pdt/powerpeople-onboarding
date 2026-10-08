"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { reloadWithNotice, takeNotice, type StaffNotice } from "@/components/staff-edit/reload";
import { Button } from "@/components/ui/button";
import { StaffSectionForm } from "@/components/staff-edit/section-form";
import type { StaffEditActions } from "@/lib/staff-edit/action-types";
import { STAFF_SECTION_LABELS, type StaffSection } from "@/lib/staff-edit/field-registry";
import type { StaffFormValues } from "@/lib/staff-edit/section-schemas";
import { STAFF_NO_CHANGE_MESSAGE, STAFF_SAVED_MESSAGE, ZVOOVE_ALIGNMENT_REMINDER } from "@/lib/staff-edit/messages";

// Section-by-section Bearbeiten wrapper. The server-rendered read-only
// section is the child; its header receives <SectionEditAction /> (via the
// section's headerAction prop), which reads this wrapper's context. While a
// section is being edited the read view is replaced by the form, so the
// stored values (including IBAN / Steuer-ID / SSN, which the server only
// hands over after an explicit Bearbeiten click) live in client memory for
// that time only.

type EditableSectionContextValue = {
  canEdit: boolean;
  isEditing: boolean;
  isLoading: boolean;
  startEdit: () => void;
};

const EditableSectionContext = createContext<EditableSectionContextValue | null>(null);

/** Renders the "Bearbeiten" control; renders nothing outside an EditableSection or when editing is not allowed. */
export function SectionEditAction() {
  const context = useContext(EditableSectionContext);
  if (!context || !context.canEdit || context.isEditing) return null;
  return (
    <Button
      type="button"
      variant="secondary"
      className="px-4 py-1.5 text-sm"
      onClick={context.startEdit}
      disabled={context.isLoading}
    >
      {context.isLoading ? "Laden…" : "Bearbeiten"}
    </Button>
  );
}

type EditableSectionProps = {
  applicantId: string;
  section: StaffSection;
  actions: StaffEditActions;
  /** Whether the applicant is editable by this role right now (the database re-checks on every action). */
  canEdit: boolean;
  /** The server-rendered read-only section. */
  children: ReactNode;
};

type EditSession = { values: StaffFormValues; version: string; key: number };

const SAVED_MESSAGE = STAFF_SAVED_MESSAGE;
const NO_CHANGE_MESSAGE = STAFF_NO_CHANGE_MESSAGE;
const ZVOOVE_REMINDER_MESSAGE = ZVOOVE_ALIGNMENT_REMINDER;

export function EditableSection({ applicantId, section, actions, canEdit, children }: EditableSectionProps) {
  const [session, setSession] = useState<EditSession | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [canReload, setCanReload] = useState(false);
  const [notice, setNotice] = useState<StaffNotice | null>(null);

  const title = STAFF_SECTION_LABELS[section];

  // The confirmation left by the reload that followed a save (see reload.ts).
  useEffect(() => {
    const remembered = takeNotice(applicantId, section);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- one-time read of an external store (sessionStorage) after hydration
    if (remembered) setNotice(remembered);
  }, [applicantId, section]);

  const load = useCallback(async () => {
    setIsLoading(true);
    setNotice(null);
    setFieldErrors({});
    setFormError(null);
    setCanReload(false);
    const result = await actions.loadSection(applicantId, section);
    setIsLoading(false);
    if (result.status !== "ok") {
      setSession(null);
      // Refused (locked / no longer in the population): reload so the page shows the real state.
      reloadWithNotice(applicantId, section, { text: result.message, tone: "error" });
      return;
    }
    setSession({ values: result.values, version: result.version, key: Date.now() });
  }, [actions, applicantId, section]);

  const context = useMemo<EditableSectionContextValue>(
    () => ({ canEdit, isEditing: session !== null, isLoading, startEdit: () => void load() }),
    [canEdit, session, isLoading, load],
  );

  async function handleSubmit(values: StaffFormValues) {
    if (!session) return;
    setIsSaving(true);
    setFieldErrors({});
    setFormError(null);
    setCanReload(false);
    const result = await actions.saveSection(applicantId, section, values, session.version);
    setIsSaving(false);

    if (result.success) {
      setSession(null);
      if (result.outcome === "no_change") {
        setNotice({ text: NO_CHANGE_MESSAGE, tone: "info" });
        return;
      }
      // Reload so every section, the Lohn cross-check and the banners show the committed state.
      reloadWithNotice(applicantId, section, {
        text: result.zvooveReminder ? ZVOOVE_REMINDER_MESSAGE : SAVED_MESSAGE,
        tone: "success",
      });
      return;
    }

    if (result.kind === "validation") {
      setFieldErrors(result.fieldErrors);
      return;
    }
    setFormError(result.message);
    if (result.kind === "conflict") setCanReload(true);
    // A refusal because the applicant was locked meanwhile: the form stays open with the
    // explanation; Abbrechen then shows the (unchanged) read view, and a reload shows the lock.
  }

  function handleCancel() {
    setSession(null);
    setFieldErrors({});
    setFormError(null);
  }

  return (
    <EditableSectionContext.Provider value={context}>
      <div className="flex flex-col gap-2" data-staff-section={section}>
        {notice && (
          <p
            role={notice.tone === "error" ? "alert" : "status"}
            className={
              notice.tone === "error"
                ? "rounded-lg bg-red-50 px-4 py-3 text-sm text-red-700"
                : notice.text === ZVOOVE_REMINDER_MESSAGE
                  ? "rounded-lg bg-amber-50 px-4 py-3 text-sm text-amber-800"
                  : "rounded-lg bg-emerald-50 px-4 py-3 text-sm text-emerald-800"
            }
          >
            {notice.text}
          </p>
        )}
        {session ? (
          <StaffSectionForm
            key={session.key}
            section={section}
            title={title}
            initialValues={session.values}
            isSaving={isSaving}
            fieldErrors={fieldErrors}
            formError={formError}
            onSubmit={handleSubmit}
            onCancel={handleCancel}
            onReload={canReload ? () => void load() : undefined}
          />
        ) : (
          children
        )}
      </div>
    </EditableSectionContext.Provider>
  );
}
