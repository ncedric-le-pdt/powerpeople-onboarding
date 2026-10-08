// User-facing strings shared by the server service and the client components.

export const STAFF_SAVED_MESSAGE = "Änderungen gespeichert.";
export const STAFF_NO_CHANGE_MESSAGE = "Es wurden keine Änderungen vorgenommen.";

/**
 * Shown after a Lohn correction of a field Zvoove also holds. Only a hint:
 * Bearbeiten never exports and never calls Zvoove, and the Lohn cross-check
 * "An Zvoove übertragen" column is derived from PowerPeople data, not read
 * from Zvoove.
 */
export const ZVOOVE_ALIGNMENT_REMINDER =
  "Änderung gespeichert. Bitte die entsprechende Angabe in Zvoove prüfen bzw. angleichen.";

export const STAFF_CONFLICT_MESSAGE =
  "Die Daten wurden zwischenzeitlich geändert. Bitte laden Sie den Abschnitt neu und prüfen Sie Ihre Änderungen.";
