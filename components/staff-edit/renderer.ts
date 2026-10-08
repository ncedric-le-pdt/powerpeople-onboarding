import type { ReactNode } from "react";
import type { StaffSection } from "@/lib/staff-edit/field-registry";

/**
 * Handed by a portal page to its read-only sections so they can offer staff
 * Bearbeiten without knowing anything about actions or roles: `wrap` puts a
 * server-rendered section inside the shared EditableSection, `action` is the
 * "Bearbeiten" control to place in the section header.
 */
export type StaffEditRenderer = {
  wrap: (section: StaffSection, node: ReactNode) => ReactNode;
  action: ReactNode;
};
