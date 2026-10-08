"use client";

import type { ComponentProps } from "react";
import { EditableSection } from "@/components/staff-edit/editable-section";
import { useApplicantExportState } from "@/components/office/applicant-export-state";

type OfficeEditableSectionProps = ComponentProps<typeof EditableSection>;

/**
 * Office flavour of the shared Bearbeiten wrapper: once the Zvoove export of
 * this very page succeeds (learned from the export action's result, before
 * any refresh), the Bearbeiten controls disappear immediately. This is only
 * the visible part — the database refuses an Office save after the handover
 * regardless of what the page shows.
 */
export function OfficeEditableSection({ canEdit, ...props }: OfficeEditableSectionProps) {
  const { applicantExported } = useApplicantExportState();
  return <EditableSection canEdit={canEdit && !applicantExported} {...props} />;
}
