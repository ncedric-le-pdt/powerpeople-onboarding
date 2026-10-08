import type { StaffHistoryEvent } from "@/lib/staff-edit/history";
import type { StaffFormValues } from "@/lib/staff-edit/section-schemas";

// Result shapes of the staff Bearbeiten Server Actions (Office and Lohn use
// the same shapes). Types only: safe to import from client components.

export type StaffLoadSectionActionResult =
  | { status: "ok"; values: StaffFormValues; version: string; dateContext: { today: string; year: number } }
  | { status: "blocked"; message: string }
  | { status: "error"; message: string };

export type StaffSaveSectionActionResult =
  | {
      success: true;
      outcome: "saved" | "no_change";
      changedLabels: string[];
      zvooveReminder: boolean;
    }
  | { success: false; kind: "validation"; fieldErrors: Record<string, string> }
  | { success: false; kind: "conflict" | "blocked" | "error"; message: string };

export type StaffHistoryActionResult =
  | { success: true; events: StaffHistoryEvent[] }
  | { success: false; error: string };

/** The three Server Actions a staff portal hands to the shared client components. */
export type StaffEditActions = {
  loadSection: (applicantId: string, section: string) => Promise<StaffLoadSectionActionResult>;
  saveSection: (
    applicantId: string,
    section: string,
    values: StaffFormValues,
    version: string,
  ) => Promise<StaffSaveSectionActionResult>;
  loadHistory: (applicantId: string) => Promise<StaffHistoryActionResult>;
};
