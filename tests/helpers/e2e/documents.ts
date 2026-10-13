import type { Locator, Page } from "@playwright/test";

/**
 * Locates a document requirement's "select a new file" control by its
 * accessible label — components/onboarding/document-upload-row.tsx
 * renders `<label>{label} auswählen</label>` wrapping a real (visually
 * hidden but not disabled/detached) `<input type="file">`, so
 * Playwright's setInputFiles works on it exactly like a real file
 * picker selection would.
 */
export function uploadInputFor(page: Page, documentLabel: string): Locator {
  return page.getByLabel(`${documentLabel} auswählen`, { exact: false });
}

export function replaceInputFor(page: Page, documentLabel: string): Locator {
  return page.getByLabel(`${documentLabel} ersetzen`, { exact: false });
}

/**
 * The Aufenthaltstitel and the Arbeitserlaubnis are uploaded as two
 * separate files, Vorderseite and Rückseite
 * (components/onboarding/document-upload-row.tsx renders one labeled
 * section per side). Locates one side's "hochladen" control.
 */
export function uploadSideInputFor(page: Page, documentLabel: string, side: "Vorderseite" | "Rückseite"): Locator {
  return page.getByRole("region", { name: `${documentLabel} ${side}` }).getByLabel(`${side} hochladen`);
}

export function replaceSideInputFor(page: Page, documentLabel: string, side: "Vorderseite" | "Rückseite"): Locator {
  return page.getByRole("region", { name: `${documentLabel} ${side}` }).getByLabel(`${side} ersetzen`);
}
