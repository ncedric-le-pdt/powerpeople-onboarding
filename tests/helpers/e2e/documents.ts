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

/**
 * One "replace" control per uploaded file. The Aufenthaltstitel and the
 * Arbeitserlaubnis take up to two files, so this can match two controls;
 * scope it to the file's list item (see replaceInputInItem) or take .first().
 */
export function replaceInputFor(page: Page, documentLabel: string): Locator {
  return page.getByLabel(`${documentLabel} ersetzen`, { exact: false });
}

/** The replace control of the uploaded file whose list item shows `filename`. */
export function replaceInputInItem(page: Page, documentLabel: string, filename: string): Locator {
  return page.getByRole("listitem").filter({ hasText: filename }).getByLabel(`${documentLabel} ersetzen`);
}
