// @vitest-environment jsdom
import { afterEach, describe, expect, test, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { ApplicantEmploymentSection } from "@/components/office/applicant-employment-section";
import { buildOfficeApplicantDetail } from "../helpers/office-applicant-detail-fixture";
import type { OfficeApplicantDetail } from "@/lib/office/applicant-detail-service";

// DetailRow renders <div><dt>label</dt><dd>value</dd></div>.
function rowValue(label: string): string | null {
  const dt = screen.getByText(label, { selector: "dt" });
  return dt.nextElementSibling?.textContent ?? null;
}

// A pre-T2 applicant: every T1/T2 employment column NULL (never backfilled).
const HISTORICAL_T2_FIELDS: Partial<OfficeApplicantDetail> = {
  currentEmployerName: null,
  currentEmploymentType: null,
  hadTempAgencyEmployment18m: null,
  priorAgencyEmployerName: null,
  priorAgencyFrom: null,
  priorAgencyTo: null,
  priorAgencyClientName: null,
  hadShortTermEmploymentThisYear: null,
  shortTermEmploymentDays: null,
  shortTermEmploymentYear: null,
};

describe("ApplicantEmploymentSection", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  describe("Aktueller Status / Arbeitgeber / Beschäftigungsumfang", () => {
    test("employed shows Hauptbeschäftigung, the employer and Vollzeit", () => {
      render(
        <ApplicantEmploymentSection
          detail={buildOfficeApplicantDetail({
            currentStatus: "employed",
            currentEmployerName: "Muster GmbH",
            currentEmploymentType: "full_time",
          })}
        />,
      );

      expect(rowValue("Aktueller Status")).toBe("Hauptbeschäftigung");
      expect(rowValue("Arbeitgeber")).toBe("Muster GmbH");
      expect(rowValue("Beschäftigungsumfang")).toBe("Vollzeit");
      expect(screen.queryByText("Beschäftigt")).not.toBeInTheDocument();
    });

    test("employed with Teilzeit", () => {
      render(
        <ApplicantEmploymentSection
          detail={buildOfficeApplicantDetail({ currentStatus: "employed", currentEmploymentType: "part_time" })}
        />,
      );

      expect(rowValue("Beschäftigungsumfang")).toBe("Teilzeit");
    });

    test("working_student shows Werkstudent and the employer, but no Beschäftigungsumfang", () => {
      render(
        <ApplicantEmploymentSection
          detail={buildOfficeApplicantDetail({
            currentStatus: "working_student",
            currentEmployerName: "Werk AG",
            currentEmploymentType: null,
          })}
        />,
      );

      expect(rowValue("Aktueller Status")).toBe("Werkstudent");
      expect(rowValue("Arbeitgeber")).toBe("Werk AG");
      expect(screen.queryByText("Beschäftigungsumfang")).not.toBeInTheDocument();
    });

    test("a historical employed applicant (employer/Umfang NULL) shows 'Nicht angegeben' for both", () => {
      render(
        <ApplicantEmploymentSection
          detail={buildOfficeApplicantDetail({ currentStatus: "employed", ...HISTORICAL_T2_FIELDS })}
        />,
      );

      expect(rowValue("Aktueller Status")).toBe("Hauptbeschäftigung");
      expect(rowValue("Arbeitgeber")).toBe("Nicht angegeben");
      expect(rowValue("Beschäftigungsumfang")).toBe("Nicht angegeben");
    });

    test("a historical working_student without employer shows 'Nicht angegeben'", () => {
      render(
        <ApplicantEmploymentSection
          detail={buildOfficeApplicantDetail({ currentStatus: "working_student", ...HISTORICAL_T2_FIELDS })}
        />,
      );

      expect(rowValue("Arbeitgeber")).toBe("Nicht angegeben");
    });

    test.each([
      ["school_student", "Schüler/in"],
      ["university_student", "Student/in"],
      ["job_seeking", "Arbeitssuchend"],
    ] as const)("%s keeps its label and has no Arbeitgeber/Beschäftigungsumfang rows", (status, label) => {
      render(<ApplicantEmploymentSection detail={buildOfficeApplicantDetail({ currentStatus: status })} />);

      expect(rowValue("Aktueller Status")).toBe(label);
      expect(screen.queryByText("Arbeitgeber")).not.toBeInTheDocument();
      expect(screen.queryByText("Beschäftigungsumfang")).not.toBeInTheDocument();
    });

    test("a NULL status keeps the existing 'Noch nicht angegeben' label", () => {
      render(<ApplicantEmploymentSection detail={buildOfficeApplicantDetail({ currentStatus: null })} />);

      expect(rowValue("Aktueller Status")).toBe("Noch nicht angegeben");
      expect(screen.queryByText("Arbeitgeber")).not.toBeInTheDocument();
    });

    test("'Sonstiger Status' only appears when current_status is 'other'", () => {
      const { rerender } = render(
        <ApplicantEmploymentSection detail={buildOfficeApplicantDetail({ currentStatus: "employed" })} />,
      );
      expect(screen.queryByText("Sonstiger Status")).not.toBeInTheDocument();

      rerender(
        <ApplicantEmploymentSection
          detail={buildOfficeApplicantDetail({ currentStatus: "other", otherCurrentStatus: "Selbstständig" })}
        />,
      );
      expect(rowValue("Sonstiger Status")).toBe("Selbstständig");
    });

    test("'Ausbildungsbetrieb' only appears for an apprentice", () => {
      const { rerender } = render(
        <ApplicantEmploymentSection detail={buildOfficeApplicantDetail({ currentStatus: "employed" })} />,
      );
      expect(screen.queryByText("Ausbildungsbetrieb")).not.toBeInTheDocument();

      rerender(
        <ApplicantEmploymentSection
          detail={buildOfficeApplicantDetail({ currentStatus: "apprentice", apprenticeshipCompanyName: "Lehrbetrieb KG" })}
        />,
      );
      expect(rowValue("Ausbildungsbetrieb")).toBe("Lehrbetrieb KG");
    });
  });

  describe("Nebenbeschäftigung (unchanged)", () => {
    test("secondary-employment detail rows only appear when hasSecondaryEmployment is true", () => {
      render(<ApplicantEmploymentSection detail={buildOfficeApplicantDetail({ hasSecondaryEmployment: false })} />);

      expect(rowValue("Aktuelle Nebenbeschäftigung")).toBe("Nein");
      expect(screen.queryByText("Art der Nebenbeschäftigung")).not.toBeInTheDocument();
    });

    test("secondary-employment type and 'other' free text appear when applicable", () => {
      render(
        <ApplicantEmploymentSection
          detail={buildOfficeApplicantDetail({
            hasSecondaryEmployment: true,
            secondaryEmploymentType: "other",
            secondaryEmploymentOther: "Kellnern",
          })}
        />,
      );

      expect(rowValue("Aktuelle Nebenbeschäftigung")).toBe("Ja");
      expect(rowValue("Art der Nebenbeschäftigung")).toBe("Sonstiges");
      expect(rowValue("Sonstige Nebenbeschäftigung")).toBe("Kellnern");
    });

    test("a typed Nebenbeschäftigung shows its employer / training company, 'Nicht angegeben' for a historical row", () => {
      const { unmount } = render(
        <ApplicantEmploymentSection
          detail={buildOfficeApplicantDetail({
            hasSecondaryEmployment: true,
            secondaryEmploymentType: "part_time",
            secondaryEmployerName: "Neben GmbH",
          })}
        />,
      );
      expect(rowValue("Arbeitgeber / Ausbildungsbetrieb (Nebenbeschäftigung)")).toBe("Neben GmbH");
      unmount();

      render(
        <ApplicantEmploymentSection
          detail={buildOfficeApplicantDetail({ hasSecondaryEmployment: true, secondaryEmploymentType: "full_time" })}
        />,
      );
      expect(rowValue("Art der Nebenbeschäftigung")).toBe("Vollzeit");
      expect(rowValue("Arbeitgeber / Ausbildungsbetrieb (Nebenbeschäftigung)")).toBe("Nicht angegeben");
    });

    test("no employer row for 'Nein' or NULL, and a stale stored name is never shown", () => {
      render(
        <ApplicantEmploymentSection
          detail={buildOfficeApplicantDetail({
            hasSecondaryEmployment: false,
            secondaryEmploymentType: "mini_job",
            secondaryEmployerName: "stale GmbH",
          })}
        />,
      );
      expect(screen.queryByText("Arbeitgeber / Ausbildungsbetrieb (Nebenbeschäftigung)")).not.toBeInTheDocument();
      expect(screen.queryByText("stale GmbH")).not.toBeInTheDocument();
    });

    test("a stored 'short_term' secondary employment stays a Nebenbeschäftigung and is not the annual question", () => {
      render(
        <ApplicantEmploymentSection
          detail={buildOfficeApplicantDetail({
            hasSecondaryEmployment: true,
            secondaryEmploymentType: "short_term",
            ...HISTORICAL_T2_FIELDS,
          })}
        />,
      );

      expect(rowValue("Art der Nebenbeschäftigung")).toBe("Kurzfristige Beschäftigung");
      expect(rowValue("Kurzfristige Beschäftigung")).toBe("Nicht angegeben");
    });

    test("a NULL Nebenbeschäftigung answer shows 'Nicht angegeben'", () => {
      render(<ApplicantEmploymentSection detail={buildOfficeApplicantDetail({ hasSecondaryEmployment: null })} />);

      expect(rowValue("Aktuelle Nebenbeschäftigung")).toBe("Nicht angegeben");
    });
  });

  describe("Vorbeschäftigung über Personaldienstleister", () => {
    const LABEL = "Vorbeschäftigung über Personaldienstleister (letzte 18 Monate)";

    test("NULL shows 'Nicht angegeben' and no detail rows", () => {
      render(<ApplicantEmploymentSection detail={buildOfficeApplicantDetail(HISTORICAL_T2_FIELDS)} />);

      expect(rowValue(LABEL)).toBe("Nicht angegeben");
      expect(screen.queryByText("Personaldienstleister (Arbeitgeber)")).not.toBeInTheDocument();
      expect(screen.queryByText("Von")).not.toBeInTheDocument();
      expect(screen.queryByText("Bis")).not.toBeInTheDocument();
      expect(screen.queryByText("Kunde / Einsatzbetrieb")).not.toBeInTheDocument();
    });

    test("Nein shows the answer but no detail rows", () => {
      render(<ApplicantEmploymentSection detail={buildOfficeApplicantDetail({ hadTempAgencyEmployment18m: false })} />);

      expect(rowValue(LABEL)).toBe("Nein");
      expect(screen.queryByText("Personaldienstleister (Arbeitgeber)")).not.toBeInTheDocument();
      expect(screen.queryByText("Kunde / Einsatzbetrieb")).not.toBeInTheDocument();
    });

    test("Ja shows employer, German-formatted Von/Bis and customer, exactly as stored", () => {
      // A period that may since have drifted out of the rolling 18-month
      // window is still shown as stored — Office never re-evaluates it.
      render(
        <ApplicantEmploymentSection
          detail={buildOfficeApplicantDetail({
            hadTempAgencyEmployment18m: true,
            priorAgencyEmployerName: "Zeitarbeit Nord GmbH",
            priorAgencyFrom: "2023-02-01",
            priorAgencyTo: "2024-03-31",
            priorAgencyClientName: "Lager Süd AG",
          })}
        />,
      );

      expect(rowValue(LABEL)).toBe("Ja");
      expect(rowValue("Personaldienstleister (Arbeitgeber)")).toBe("Zeitarbeit Nord GmbH");
      expect(rowValue("Von")).toBe("01.02.2023");
      expect(rowValue("Bis")).toBe("31.03.2024");
      expect(rowValue("Kunde / Einsatzbetrieb")).toBe("Lager Süd AG");
    });
  });

  describe("Kurzfristige Beschäftigung", () => {
    test("NULL shows 'Nicht angegeben' without inventing a year", () => {
      render(<ApplicantEmploymentSection detail={buildOfficeApplicantDetail(HISTORICAL_T2_FIELDS)} />);

      expect(rowValue("Kurzfristige Beschäftigung")).toBe("Nicht angegeben");
      expect(screen.queryByText(/Kurzfristige Beschäftigung im Jahr/)).not.toBeInTheDocument();
    });

    test("Nein is labelled with the stored year", () => {
      render(
        <ApplicantEmploymentSection
          detail={buildOfficeApplicantDetail({
            hadShortTermEmploymentThisYear: false,
            shortTermEmploymentYear: 2026,
            shortTermEmploymentDays: null,
          })}
        />,
      );

      expect(rowValue("Kurzfristige Beschäftigung im Jahr 2026")).toBe("Nein");
    });

    test("Ja shows the stored year and number of days", () => {
      render(
        <ApplicantEmploymentSection
          detail={buildOfficeApplicantDetail({
            hadShortTermEmploymentThisYear: true,
            shortTermEmploymentYear: 2026,
            shortTermEmploymentDays: 25,
          })}
        />,
      );

      expect(rowValue("Kurzfristige Beschäftigung im Jahr 2026")).toBe("Ja, 25 Tage");
    });

    test("a single day reads 'Tag'", () => {
      render(
        <ApplicantEmploymentSection
          detail={buildOfficeApplicantDetail({
            hadShortTermEmploymentThisYear: true,
            shortTermEmploymentYear: 2026,
            shortTermEmploymentDays: 1,
          })}
        />,
      );

      expect(rowValue("Kurzfristige Beschäftigung im Jahr 2026")).toBe("Ja, 1 Tag");
    });

    test("an answer stored for a previous year keeps that year, never the current one", () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2027-02-10T12:00:00Z"));

      render(
        <ApplicantEmploymentSection
          detail={buildOfficeApplicantDetail({
            hadShortTermEmploymentThisYear: true,
            shortTermEmploymentYear: 2026,
            shortTermEmploymentDays: 40,
          })}
        />,
      );

      expect(rowValue("Kurzfristige Beschäftigung im Jahr 2026")).toBe("Ja, 40 Tage");
      expect(screen.queryByText(/im Jahr 2027/)).not.toBeInTheDocument();
    });
  });

  describe("Eintrittstermin and legacy rows", () => {
    test("the start date is labelled 'Frühestmöglicher Eintrittstermin'", () => {
      render(<ApplicantEmploymentSection detail={buildOfficeApplicantDetail({ desiredStartDate: "2027-01-01" })} />);

      expect(rowValue("Frühestmöglicher Eintrittstermin")).toBe("01.01.2027");
      expect(screen.queryByText("Gewünschter Eintrittstermin")).not.toBeInTheDocument();
    });

    test("the legacy 'Art der Beschäftigung' (preferred_employment_type) is no longer rendered", () => {
      // minijob only exists in the legacy option list, so its label can
      // only come from preferredEmploymentType.
      render(
        <ApplicantEmploymentSection
          detail={buildOfficeApplicantDetail({ preferredEmploymentType: "minijob", currentStatus: "job_seeking" })}
        />,
      );

      expect(screen.queryByText("Art der Beschäftigung")).not.toBeInTheDocument();
      expect(screen.queryByText("Minijob")).not.toBeInTheDocument();
    });

    // Launch-critical Office UI ticket: display-only removal, unchanged
    // by T3. The fields stay on OfficeApplicantDetail (XLSX export).
    test("'Gewünschte Wochenstunden' and 'Haupt- oder Nebenbeschäftigung' are still not rendered", () => {
      render(
        <ApplicantEmploymentSection
          detail={buildOfficeApplicantDetail({ weeklyHours: "40", employmentPriority: "secondary" })}
        />,
      );

      expect(screen.queryByText("Gewünschte Wochenstunden")).not.toBeInTheDocument();
      expect(screen.queryByText("Haupt- oder Nebenbeschäftigung")).not.toBeInTheDocument();
      expect(screen.queryByText("40")).not.toBeInTheDocument();
      expect(screen.queryByText("Nebenbeschäftigung", { selector: "dd" })).not.toBeInTheDocument();
    });
  });
});

describe("ApplicantEmploymentSection — Nebenbeschäftigung answered under the earlier question", () => {
  test("a Ja without confirmation is shown with the historical indication, never as a plain Ja", () => {
    render(
      <ApplicantEmploymentSection
        detail={buildOfficeApplicantDetail({ hasSecondaryEmployment: true, secondaryEmploymentConfirmedAt: null, secondaryEmploymentType: "mini_job" })}
      />,
    );
    expect(rowValue("Aktuelle Nebenbeschäftigung")).toBe("Ja (frühere Fragestellung, nicht bestätigt)");
  });

  test.each([
    [false, null, "Nein"],
    [false, "2026-11-05T09:00:00+00:00", "Nein"],
    [null, null, "Nicht angegeben"],
    [true, "2026-11-05T09:00:00+00:00", "Ja"],
  ])("%s with marker %s reads %s", (answer, confirmedAt, text) => {
    render(
      <ApplicantEmploymentSection
        detail={buildOfficeApplicantDetail({ hasSecondaryEmployment: answer, secondaryEmploymentConfirmedAt: confirmedAt })}
      />,
    );
    expect(rowValue("Aktuelle Nebenbeschäftigung")).toBe(text);
  });
});
