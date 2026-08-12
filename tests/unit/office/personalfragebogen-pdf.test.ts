import { describe, expect, test, vi } from "vitest";
import {
  buildPersonalfragebogenSections,
  generatePersonalfragebogenPdf,
} from "@/lib/office/personalfragebogen-pdf";
import { buildOfficeApplicantDetail } from "../../helpers/office-applicant-detail-fixture";

vi.mock("server-only", () => ({}));

const UNMASKED_BANK_DETAILS = { accountHolder: "Anna Muster", iban: "DE89370400440532013000", taxId: "12345678901" };

describe("buildPersonalfragebogenSections — pure data shaping, no PDF/layout code", () => {
  test("returns exactly the 7 sections mirroring the Office applicant detail page, in order", () => {
    const detail = buildOfficeApplicantDetail();
    const sections = buildPersonalfragebogenSections(detail, UNMASKED_BANK_DETAILS);

    expect(sections.map((s) => s.title)).toEqual([
      "Übersicht",
      "Persönliche Daten",
      "Adresse",
      "Beschäftigung",
      "Bank & Steuer",
      "Zusätzliche Angaben",
      "Einreichung",
    ]);
  });

  test("never includes a 'Dokumente' section — documents are physical files in the ZIP, not restated here", () => {
    const detail = buildOfficeApplicantDetail();
    const sections = buildPersonalfragebogenSections(detail, UNMASKED_BANK_DETAILS);

    expect(sections.some((s) => s.title === "Dokumente")).toBe(false);
  });

  test("Persönliche Daten rows match the detail fixture field-for-field", () => {
    const detail = buildOfficeApplicantDetail({ firstName: "Anna", lastName: "Muster" });
    const sections = buildPersonalfragebogenSections(detail, UNMASKED_BANK_DETAILS);
    const rows = sections.find((s) => s.title === "Persönliche Daten")!.rows;

    expect(rows).toEqual([
      { label: "Vorname", value: "Anna" },
      { label: "Nachname", value: "Muster" },
      { label: "Geburtsdatum", value: "15.05.1990" },
      { label: "Geburtsort", value: "Berlin" },
      { label: "Geburtsland", value: "Deutschland" },
      { label: "Staatsangehörigkeit", value: "Deutschland" },
      { label: "Geschlecht", value: "Weiblich" },
      { label: "Familienstand", value: "Ledig" },
    ]);
  });

  test("Bank & Steuer uses the caller-supplied UNMASKED values, never detail.ibanMasked/taxIdMasked", () => {
    const detail = buildOfficeApplicantDetail({ ibanMasked: "••••••••••••••••••3000", taxIdMasked: "•••••••8901" });
    const bankDetails = { accountHolder: "Anna Muster", iban: "DE89370400440532013000", taxId: "12345678901" };
    const sections = buildPersonalfragebogenSections(detail, bankDetails);
    const rows = sections.find((s) => s.title === "Bank & Steuer")!.rows;

    expect(rows).toEqual([
      { label: "Kontoinhaber", value: "Anna Muster" },
      { label: "IBAN", value: "DE89370400440532013000" },
      { label: "Steuer-ID", value: "12345678901" },
    ]);
  });

  test("null unmasked bank values display as 'Nicht angegeben', not blank", () => {
    const detail = buildOfficeApplicantDetail();
    const sections = buildPersonalfragebogenSections(detail, { accountHolder: null, iban: null, taxId: null });
    const rows = sections.find((s) => s.title === "Bank & Steuer")!.rows;

    expect(rows.every((row) => row.value === "Nicht angegeben")).toBe(true);
  });

  describe("Beschäftigung — conditional rows", () => {
    test("'Sonstiger Status' is omitted unless currentStatus is 'other'", () => {
      const detail = buildOfficeApplicantDetail({ currentStatus: "employed" });
      const sections = buildPersonalfragebogenSections(detail, UNMASKED_BANK_DETAILS);
      expect(sections.find((s) => s.title === "Beschäftigung")!.rows.map((r) => r.label)).not.toContain(
        "Sonstiger Status",
      );
    });

    test("'Sonstiger Status' is included when currentStatus is 'other'", () => {
      const detail = buildOfficeApplicantDetail({ currentStatus: "other", otherCurrentStatus: "Freiberuflich" });
      const sections = buildPersonalfragebogenSections(detail, UNMASKED_BANK_DETAILS);
      const rows = sections.find((s) => s.title === "Beschäftigung")!.rows;
      expect(rows).toContainEqual({ label: "Sonstiger Status", value: "Freiberuflich" });
    });

    test("secondary-employment rows only appear when hasSecondaryEmployment is true", () => {
      const withoutSecondary = buildOfficeApplicantDetail({ hasSecondaryEmployment: false });
      const rowsWithout = buildPersonalfragebogenSections(withoutSecondary, UNMASKED_BANK_DETAILS).find(
        (s) => s.title === "Beschäftigung",
      )!.rows;
      expect(rowsWithout.map((r) => r.label)).not.toContain("Art der Nebenbeschäftigung");

      const withSecondary = buildOfficeApplicantDetail({
        hasSecondaryEmployment: true,
        secondaryEmploymentType: "other",
        secondaryEmploymentOther: "Kellnern",
      });
      const rowsWith = buildPersonalfragebogenSections(withSecondary, UNMASKED_BANK_DETAILS).find(
        (s) => s.title === "Beschäftigung",
      )!.rows;
      expect(rowsWith.map((r) => r.label)).toContain("Art der Nebenbeschäftigung");
      expect(rowsWith).toContainEqual({ label: "Sonstige Nebenbeschäftigung", value: "Kellnern" });
    });

    test("'Ausbildungsbetrieb' only appears for an apprentice", () => {
      const apprentice = buildOfficeApplicantDetail({
        currentStatus: "apprentice",
        apprenticeshipCompanyName: "PowerPeople GmbH",
      });
      const rows = buildPersonalfragebogenSections(apprentice, UNMASKED_BANK_DETAILS).find(
        (s) => s.title === "Beschäftigung",
      )!.rows;
      expect(rows).toContainEqual({ label: "Ausbildungsbetrieb", value: "PowerPeople GmbH" });

      const employed = buildOfficeApplicantDetail({ currentStatus: "employed" });
      const employedRows = buildPersonalfragebogenSections(employed, UNMASKED_BANK_DETAILS).find(
        (s) => s.title === "Beschäftigung",
      )!.rows;
      expect(employedRows.map((r) => r.label)).not.toContain("Ausbildungsbetrieb");
    });
  });

  describe("Zusätzliche Angaben — permit rows only for a confirmed non-EU applicant", () => {
    test("permit rows are omitted for an EU applicant", () => {
      const detail = buildOfficeApplicantDetail({ isEuCitizen: true });
      const rows = buildPersonalfragebogenSections(detail, UNMASKED_BANK_DETAILS).find(
        (s) => s.title === "Zusätzliche Angaben",
      )!.rows;
      expect(rows.map((r) => r.label)).not.toContain("Gültiger Aufenthaltstitel");
    });

    test("permit rows are omitted while EU status is still undetermined (null)", () => {
      const detail = buildOfficeApplicantDetail({ isEuCitizen: null });
      const rows = buildPersonalfragebogenSections(detail, UNMASKED_BANK_DETAILS).find(
        (s) => s.title === "Zusätzliche Angaben",
      )!.rows;
      expect(rows.map((r) => r.label)).not.toContain("Gültiger Aufenthaltstitel");
    });

    test("permit rows appear for a confirmed non-EU applicant, and 'Gültig bis' only when a value exists", () => {
      const withoutValidUntil = buildOfficeApplicantDetail({
        isEuCitizen: false,
        hasResidencePermit: true,
        hasWorkPermit: true,
        permitValidUntil: null,
      });
      const rowsWithout = buildPersonalfragebogenSections(withoutValidUntil, UNMASKED_BANK_DETAILS).find(
        (s) => s.title === "Zusätzliche Angaben",
      )!.rows;
      expect(rowsWithout.map((r) => r.label)).toContain("Gültiger Aufenthaltstitel");
      expect(rowsWithout.map((r) => r.label)).not.toContain("Gültig bis");

      const withValidUntil = buildOfficeApplicantDetail({
        isEuCitizen: false,
        hasResidencePermit: true,
        hasWorkPermit: true,
        permitValidUntil: "2028-01-01",
      });
      const rowsWith = buildPersonalfragebogenSections(withValidUntil, UNMASKED_BANK_DETAILS).find(
        (s) => s.title === "Zusätzliche Angaben",
      )!.rows;
      expect(rowsWith).toContainEqual({ label: "Gültig bis", value: "01.01.2028" });
    });
  });
});

describe("generatePersonalfragebogenPdf — real pdfkit output, no mocking", () => {
  test("produces a well-formed PDF buffer (starts with the %PDF magic bytes)", async () => {
    const detail = buildOfficeApplicantDetail();
    const sections = buildPersonalfragebogenSections(detail, UNMASKED_BANK_DETAILS);

    const buffer = await generatePersonalfragebogenPdf({ applicantName: "Anna Muster", sections });

    expect(buffer.subarray(0, 4).toString("ascii")).toBe("%PDF");
    expect(buffer.byteLength).toBeGreaterThan(1000);
  });

  test("handles an all-empty section list without throwing", async () => {
    const buffer = await generatePersonalfragebogenPdf({ applicantName: "Anna Muster", sections: [] });
    expect(buffer.subarray(0, 4).toString("ascii")).toBe("%PDF");
  });
});
