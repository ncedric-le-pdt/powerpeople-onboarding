// A full page reload that carries a one-time notice across it.
//
// Why not router.refresh(): in production builds a refresh after a Server
// Action was observed to fetch the correct updated page and then
// intermittently never apply it (see WorkflowStatusControls and
// ReviewableDocumentRow, which avoid depending on it for the same reason).
// After a staff correction the read-only sections, the Lohn cross-check
// ("An Zvoove übertragen"), the lock banner and "Nach Erledigt geändert" must
// all show the committed state, so a reload is used: it is deterministic.
// The confirmation message survives it through sessionStorage.

export type StaffNotice = { text: string; tone: "success" | "info" | "error" };

const key = (applicantId: string, section: string) => `pp-staff-edit-notice:${applicantId}:${section}`;

export function reloadPage(): void {
  window.location.reload();
}

export function reloadWithNotice(applicantId: string, section: string, notice: StaffNotice): void {
  try {
    window.sessionStorage.setItem(key(applicantId, section), JSON.stringify(notice));
  } catch {
    // Storage can be unavailable (private mode); the reload still shows the new data.
  }
  reloadPage();
}

/** Returns and clears the notice left by the reload that just happened, if any. */
export function takeNotice(applicantId: string, section: string): StaffNotice | null {
  try {
    const raw = window.sessionStorage.getItem(key(applicantId, section));
    if (raw === null) return null;
    window.sessionStorage.removeItem(key(applicantId, section));
    const parsed = JSON.parse(raw) as StaffNotice;
    return typeof parsed.text === "string" ? parsed : null;
  } catch {
    return null;
  }
}
