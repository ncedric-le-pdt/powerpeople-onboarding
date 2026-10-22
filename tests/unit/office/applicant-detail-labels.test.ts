import { describe, expect, test } from "vitest";
import { EXPORT_FIELD_NAMES } from "@/lib/zvoove/outbound/errors";
import {
  NOT_SPECIFIED_LABEL,
  displayBoolean,
  displayValue,
  formatDocumentStatusLabel,
  formatDocumentTypeLabel,
  formatEmploymentPriorityLabel,
  formatEmploymentTypeLabel,
  formatGenderLabel,
  formatGermanDateOnly,
  formatInsuranceStatusLabel,
  formatInsuranceTypeLabel,
  formatMaritalStatusLabel,
  formatSecondaryEmploymentTypeLabel,
  formatZvooveAttemptStatusLabel,
  formatZvooveDocumentErrorExplanation,
  formatZvooveDocumentExportStatusLabel,
  formatZvooveExportErrorExplanation,
  formatZvooveExportFieldLabel,
} from "@/lib/office/applicant-detail-labels";

describe("displayValue", () => {
  test("null falls back to the not-specified label", () => {
    expect(displayValue(null)).toBe(NOT_SPECIFIED_LABEL);
  });

  test("whitespace-only falls back to the not-specified label", () => {
    expect(displayValue("   ")).toBe(NOT_SPECIFIED_LABEL);
  });

  test("a real value is trimmed and returned as-is", () => {
    expect(displayValue("  Berlin  ")).toBe("Berlin");
  });
});

describe("displayBoolean", () => {
  test("null falls back to the not-specified label, not a silent 'Nein'", () => {
    expect(displayBoolean(null)).toBe(NOT_SPECIFIED_LABEL);
  });

  test("true renders as Ja, false as Nein", () => {
    expect(displayBoolean(true)).toBe("Ja");
    expect(displayBoolean(false)).toBe("Nein");
  });
});

describe("formatGenderLabel", () => {
  test("a canonical German value passes through", () => {
    expect(formatGenderLabel("Weiblich")).toBe("Weiblich");
  });

  test("a legacy English value is resolved to its German equivalent", () => {
    expect(formatGenderLabel("female")).toBe("Weiblich");
  });

  test("null falls back to the not-specified label", () => {
    expect(formatGenderLabel(null)).toBe(NOT_SPECIFIED_LABEL);
  });
});

describe("formatMaritalStatusLabel — Ledig / Sonstiges and the retired Geschieden", () => {
  test("the canonical stored value Ledig is labelled Ledig / Sonstiges", () => {
    expect(formatMaritalStatusLabel("Ledig")).toBe("Ledig / Sonstiges");
    expect(formatMaritalStatusLabel("single")).toBe("Ledig / Sonstiges");
  });

  test("a historical Geschieden (and the legacy English divorced) stays readable as Geschieden", () => {
    expect(formatMaritalStatusLabel("Geschieden")).toBe("Geschieden");
    expect(formatMaritalStatusLabel("divorced")).toBe("Geschieden");
  });
});

describe("formatSecondaryEmploymentTypeLabel — historical full_time", () => {
  test("full_time is no longer selectable but still labelled Vollzeit", () => {
    expect(formatSecondaryEmploymentTypeLabel("full_time")).toBe("Vollzeit");
  });
});

describe("formatMaritalStatusLabel", () => {
  test("a legacy English value is resolved", () => {
    expect(formatMaritalStatusLabel("married")).toBe("Verheiratet");
  });

  test("null falls back to the not-specified label", () => {
    expect(formatMaritalStatusLabel(null)).toBe(NOT_SPECIFIED_LABEL);
  });
});

describe("formatEmploymentTypeLabel / formatEmploymentPriorityLabel / formatSecondaryEmploymentTypeLabel", () => {
  test("known enum values map to German labels", () => {
    expect(formatEmploymentTypeLabel("full_time")).toBe("Vollzeit");
    expect(formatEmploymentPriorityLabel("primary")).toBe("Hauptbeschäftigung");
    expect(formatSecondaryEmploymentTypeLabel("mini_job")).toBe("Minijob");
  });

  test("null falls back to the not-specified label for all three", () => {
    expect(formatEmploymentTypeLabel(null)).toBe(NOT_SPECIFIED_LABEL);
    expect(formatEmploymentPriorityLabel(null)).toBe(NOT_SPECIFIED_LABEL);
    expect(formatSecondaryEmploymentTypeLabel(null)).toBe(NOT_SPECIFIED_LABEL);
  });

  test("an unrecognized value is preserved as plain text, not discarded", () => {
    expect(formatEmploymentTypeLabel("some_legacy_value")).toBe("some_legacy_value");
  });
});

describe("formatInsuranceTypeLabel / formatInsuranceStatusLabel", () => {
  test("known enum values map to German labels", () => {
    expect(formatInsuranceTypeLabel("gesetzlich")).toBe("Gesetzlich versichert");
    expect(formatInsuranceStatusLabel("family")).toBe("Familienversichert");
  });

  test("null falls back to the not-specified label", () => {
    expect(formatInsuranceTypeLabel(null)).toBe(NOT_SPECIFIED_LABEL);
    expect(formatInsuranceStatusLabel(null)).toBe(NOT_SPECIFIED_LABEL);
  });
});

describe("formatGermanDateOnly", () => {
  test("formats a bare YYYY-MM-DD value as DD.MM.YYYY", () => {
    expect(formatGermanDateOnly("1990-05-15")).toBe("15.05.1990");
  });

  test("null falls back to the not-specified label", () => {
    expect(formatGermanDateOnly(null)).toBe(NOT_SPECIFIED_LABEL);
  });

  test("a value that doesn't match the expected pattern is returned unchanged, not discarded", () => {
    expect(formatGermanDateOnly("not-a-date")).toBe("not-a-date");
  });
});

describe("formatDocumentTypeLabel", () => {
  test("a known document type maps to its German label", () => {
    expect(formatDocumentTypeLabel("infection_protection_instruction")).toBe("Infektionsschutzbelehrung");
  });

  test("an unknown document type falls back to the raw value, never hidden", () => {
    expect(formatDocumentTypeLabel("some_future_type")).toBe("some_future_type");
  });
});

describe("formatDocumentStatusLabel", () => {
  test("null (no active document) renders as 'Nicht hochgeladen'", () => {
    expect(formatDocumentStatusLabel(null)).toBe("Nicht hochgeladen");
  });

  test.each([
    ["pending_upload", "Upload noch nicht bestätigt"],
    ["uploaded", "Hochgeladen"],
    ["verified", "Geprüft"],
    ["rejected", "Abgelehnt"],
  ] as const)("%s → %s", (status, label) => {
    expect(formatDocumentStatusLabel(status)).toBe(label);
  });
});

describe("formatZvooveAttemptStatusLabel", () => {
  test("already_current is never worded as a failure", () => {
    const label = formatZvooveAttemptStatusLabel("already_current");
    expect(label).toBe("Bereits aktuell");
    expect(label.toLowerCase()).not.toContain("fehlge");
  });

  test.each([
    ["pending", "Ausstehend"],
    ["success", "Erfolgreich"],
    ["verification_failed", "Prüfung fehlgeschlagen"],
    ["failed", "Fehlgeschlagen"],
    ["partial_success", "Teilweise erfolgreich"],
  ] as const)("%s → %s", (status, label) => {
    expect(formatZvooveAttemptStatusLabel(status)).toBe(label);
  });
});

describe("formatZvooveDocumentExportStatusLabel", () => {
  test.each([
    ["pending", "Ausstehend"],
    ["success", "Erfolgreich"],
    ["failed", "Fehlgeschlagen"],
    ["reconciliation_required", "Abstimmung erforderlich"],
  ] as const)("%s → %s", (status, label) => {
    expect(formatZvooveDocumentExportStatusLabel(status)).toBe(label);
  });
});

describe("formatZvooveExportFieldLabel", () => {
  test("every field in the export vocabulary has a German label, never the raw name", () => {
    for (const field of EXPORT_FIELD_NAMES) {
      const label = formatZvooveExportFieldLabel(field);
      expect(label).not.toBe(field);
      expect(label.trim()).not.toBe("");
    }
  });

  test.each([
    ["birthDate", "Geburtsdatum"],
    ["birthCountryCode", "Geburtsland"],
    ["citizenshipCountryCode", "Staatsangehörigkeit"],
    ["gender", "Geschlecht"],
    ["maritalStatus", "Familienstand"],
    ["address.streetAddress", "Straße und Hausnummer"],
  ])("%s → %s", (field, label) => {
    expect(formatZvooveExportFieldLabel(field)).toBe(label);
  });

  test("an unknown or inherited name falls back to the raw value", () => {
    expect(formatZvooveExportFieldLabel("someFutureField")).toBe("someFutureField");
    expect(formatZvooveExportFieldLabel("constructor")).toBe("constructor");
  });
});

describe("formatZvooveExportErrorExplanation", () => {
  test("invalid_country_mapping explains which fields and that nothing was transferred", () => {
    expect(formatZvooveExportErrorExplanation("invalid_country_mapping")).toBe(
      "Ein Land (Adresse, Geburtsland oder Staatsangehörigkeit) kann in zvoove nicht abgebildet werden. Es wurde nichts übertragen.",
    );
  });

  test("an unknown or inherited code falls back to a generic explanation", () => {
    expect(formatZvooveExportErrorExplanation("something_new")).toBe("Unbekannter Fehler.");
    expect(formatZvooveExportErrorExplanation("constructor")).toBe("Unbekannter Fehler.");
  });
});

describe("formatZvooveDocumentErrorExplanation", () => {
  test("a known HTTP-client code has a German explanation", () => {
    expect(formatZvooveDocumentErrorExplanation("timeout")).toBe("zvoove hat nicht rechtzeitig geantwortet.");
  });

  test("an unknown code falls back to a generic explanation", () => {
    expect(formatZvooveDocumentErrorExplanation("something_new")).toBe("Unbekannter Fehler.");
  });
});

describe("displaySecondaryEmployment (question reworded to \"Üben Sie aktuell eine Nebenbeschäftigung aus?\")", () => {
  test("only a Ja without confirmation gets the historical indication", async () => {
    const { displaySecondaryEmployment } = await import("@/lib/office/applicant-detail-labels");
    expect(displaySecondaryEmployment(true, null)).toBe("Ja (frühere Fragestellung, nicht bestätigt)");
    expect(displaySecondaryEmployment(true, "2026-11-05T09:00:00+00:00")).toBe("Ja");
    expect(displaySecondaryEmployment(false, null)).toBe("Nein");
    expect(displaySecondaryEmployment(null, null)).toBe("Nicht angegeben");
  });
});
