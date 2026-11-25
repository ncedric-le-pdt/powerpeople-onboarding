import "server-only";
import {
  DOCUMENT_REQUIREMENT_DEFINITIONS,
  DOCUMENT_TYPE,
  INFECTION_PROTECTION_INSTRUCTION_URL,
} from "@/lib/onboarding/document-requirements";
import type { EmailListItem } from "@/lib/email/layout";

// The reminder services pass display labels resolved from
// DOCUMENT_REQUIREMENT_DEFINITIONS; matching against the same catalog entry
// keeps this in step with the label the applicant sees everywhere else.
const INFECTION_PROTECTION_LABEL = DOCUMENT_REQUIREMENT_DEFINITIONS.find(
  (definition) => definition.documentType === DOCUMENT_TYPE.INFECTION_PROTECTION_INSTRUCTION,
)?.label;

export const INFECTION_PROTECTION_REMINDER_NOTE =
  "(Falls Sie noch keine Infektionsschutzbelehrung haben, können Sie sie hier online absolvieren.)";

export const INFECTION_PROTECTION_PROVIDER_CAPTION =
  "Externer Anbieter, nicht Teil des Power-People-Portals.";

/**
 * Turns resolved document labels into list items. Only the
 * Infektionsschutz-Erstbelehrung item gets the external-provider hint, and
 * only when it is actually in the list.
 */
export function buildMissingDocumentItems(labels: string[]): EmailListItem[] {
  return labels.map((label) =>
    INFECTION_PROTECTION_LABEL !== undefined && label === INFECTION_PROTECTION_LABEL
      ? {
          text: label,
          note: {
            text: INFECTION_PROTECTION_REMINDER_NOTE,
            url: INFECTION_PROTECTION_INSTRUCTION_URL,
            caption: INFECTION_PROTECTION_PROVIDER_CAPTION,
          },
        }
      : { text: label },
  );
}
