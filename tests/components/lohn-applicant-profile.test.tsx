// @vitest-environment jsdom
import { afterEach, describe, expect, test, vi } from "vitest";

// The Bank card reads the server-only bank directory (Server Component).
vi.mock("server-only", () => ({}));
import { render, screen, within } from "@testing-library/react";
import { LohnApplicantProfileSection } from "@/components/lohn/lohn-applicant-profile";
import type { LohnApplicantProfile } from "@/lib/lohn/applicant-profile-service";
import type { LohnApplicantBank } from "@/lib/lohn/applicant-bank-service";
import { EMPTY_STORED_BANK_IDENTIFICATION } from "@/lib/bank/types";

const TAX_ID = "12345678903";
const SSN = "12010180A123";

function profile(overrides: Partial<LohnApplicantProfile> = {}): LohnApplicantProfile {
  return {
    applicantId: "22222222-2222-4222-8222-222222222222",
    isEuCitizen: true,
    residencePermitValidUntil: null,
    workPermitValidUntil: null,
    currentStatus: "university_student",
    otherCurrentStatus: null,
    apprenticeshipCompanyName: null,
    currentEmployerName: null,
    currentEmploymentType: null,
    desiredStartDate: "2026-11-01",
    hasSecondaryEmployment: false,
    secondaryEmploymentType: null,
    secondaryEmploymentOther: null,
    secondaryEmployerName: null,
    hadTempAgencyEmployment18m: false,
    priorAgencyEmployerName: null,
    priorAgencyFrom: null,
    priorAgencyTo: null,
    priorAgencyClientName: null,
    hadShortTermEmploymentThisYear: false,
    shortTermEmploymentDays: null,
    shortTermEmploymentYear: 2026,
    taxId: TAX_ID,
    socialSecurityNumber: SSN,
    insuranceType: "gesetzlich",
    insuranceStatus: "self",
    providerName: "AOK",
    ...overrides,
  };
}

// A pre-T2 applicant: every T1/T2 column NULL, never backfilled.
const HISTORICAL: Partial<LohnApplicantProfile> = {
  isEuCitizen: null,
  currentStatus: null,
  desiredStartDate: null,
  hasSecondaryEmployment: null,
  currentEmployerName: null,
  currentEmploymentType: null,
  hadTempAgencyEmployment18m: null,
  hadShortTermEmploymentThisYear: null,
  shortTermEmploymentDays: null,
  shortTermEmploymentYear: null,
  taxId: null,
  socialSecurityNumber: null,
  insuranceType: null,
  insuranceStatus: null,
  providerName: null,
};

function card(title: string): HTMLElement {
  return screen.getByRole("region", { name: title });
}

/** Row value inside one card: <div><dt>label</dt><dd>value</dd></div>. */
function rowValue(cardTitle: string, label: string): string | null {
  const dt = within(card(cardTitle)).getByText(label, { selector: "dt" });
  return dt.nextElementSibling?.textContent ?? null;
}

function hasRow(cardTitle: string, label: string): boolean {
  return within(card(cardTitle)).queryByText(label, { selector: "dt" }) !== null;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("LohnApplicantProfileSection — section", () => {
  test("has the source heading, the explanation and the four cards in order", () => {
    render(<LohnApplicantProfileSection profile={profile()} />);
    expect(screen.getByRole("heading", { level: 2, name: "Weitere Angaben aus PowerPeople" })).toBeInTheDocument();
    expect(
      screen.getByText("Zusätzliche Angaben aus PowerPeople, die nicht Teil der oben dargestellten Zvoove-Exportdaten sind."),
    ).toBeInTheDocument();
    expect(screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent)).toEqual([
      "Beschäftigung",
      "Steuer",
      "Versicherung",
    ]);
  });

  test("shows the Aufenthalt card (before Beschäftigung) only for a non-EU applicant with a permit date", () => {
    render(<LohnApplicantProfileSection profile={profile({ isEuCitizen: false, residencePermitValidUntil: "2030-01-01" })} />);
    expect(screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent)).toEqual([
      "Aufenthalt",
      "Beschäftigung",
      "Steuer",
      "Versicherung",
    ]);
  });

  test("never introduces a heading that collides with the existing page sections", () => {
    render(<LohnApplicantProfileSection profile={profile()} />);
    for (const name of ["Persönliche Daten", "Dokumente", "Exportierte Daten", "Bankverbindung"]) {
      expect(screen.queryByRole("heading", { name: new RegExp(name) })).toBeNull();
    }
  });

  test("never repeats the work permit date that Exportierte Daten already shows", () => {
    render(
      <LohnApplicantProfileSection
        profile={profile({ isEuCitizen: false, residencePermitValidUntil: "2030-01-01", workPermitValidUntil: "2029-06-30" })}
      />,
    );
    expect(screen.queryByText(/Arbeitserlaubnis/)).toBeNull();
    expect(screen.queryByText("30.06.2029")).toBeNull();
  });
});

describe("Aufenthalt", () => {
  test("never renders an EU-Bürger row, whatever the derived EU status", () => {
    for (const isEuCitizen of [true, false, null]) {
      const { container, unmount } = render(
        <LohnApplicantProfileSection profile={profile({ isEuCitizen, residencePermitValidUntil: "2030-01-01" })} />,
      );
      expect(container).not.toHaveTextContent("EU-Bürger");
      unmount();
    }
  });

  test("EU true: no Aufenthalt card, and a stale residence permit date is not shown", () => {
    render(<LohnApplicantProfileSection profile={profile({ isEuCitizen: true, residencePermitValidUntil: "2030-01-01" })} />);
    expect(screen.queryByRole("region", { name: "Aufenthalt" })).toBeNull();
    expect(screen.queryByText("01.01.2030")).toBeNull();
  });

  test("EU false with a stored date: the card shows the German-formatted residence permit date", () => {
    render(<LohnApplicantProfileSection profile={profile({ isEuCitizen: false, residencePermitValidUntil: "2030-01-01" })} />);
    expect(rowValue("Aufenthalt", "Aufenthaltstitel gültig bis")).toBe("01.01.2030");
  });

  test("EU false without a date: the card is still shown, reading Nicht angegeben", () => {
    render(<LohnApplicantProfileSection profile={profile({ isEuCitizen: false, residencePermitValidUntil: null })} />);
    expect(rowValue("Aufenthalt", "Aufenthaltstitel gültig bis")).toBe("Nicht angegeben");
  });

  test("EU false: the card holds only the Aufenthaltstitel row, never the work permit", () => {
    render(
      <LohnApplicantProfileSection
        profile={profile({ isEuCitizen: false, residencePermitValidUntil: null, workPermitValidUntil: "2029-06-30" })}
      />,
    );
    expect(within(card("Aufenthalt")).getAllByText(/gültig bis/)).toHaveLength(1);
    expect(within(card("Aufenthalt")).queryByText(/Arbeitserlaubnis/)).toBeNull();
  });

  test("EU NULL: no Aufenthalt card, and a stale residence permit date is not shown", () => {
    render(<LohnApplicantProfileSection profile={profile({ isEuCitizen: null, residencePermitValidUntil: "2030-01-01" })} />);
    expect(screen.queryByRole("region", { name: "Aufenthalt" })).toBeNull();
    expect(screen.queryByText("01.01.2030")).toBeNull();
  });
});

describe("Beschäftigung", () => {
  test("Hauptbeschäftigung shows employer and Vollzeit", () => {
    render(
      <LohnApplicantProfileSection
        profile={profile({ currentStatus: "employed", currentEmployerName: "Werk GmbH", currentEmploymentType: "full_time" })}
      />,
    );
    expect(rowValue("Beschäftigung", "Aktueller Status")).toBe("Hauptbeschäftigung");
    expect(rowValue("Beschäftigung", "Arbeitgeber")).toBe("Werk GmbH");
    expect(rowValue("Beschäftigung", "Beschäftigungsumfang")).toBe("Vollzeit");
    expect(hasRow("Beschäftigung", "Ausbildungsbetrieb")).toBe(false);
  });

  test("Hauptbeschäftigung: Teilzeit, and a historical NULL employer/scope reads Nicht angegeben", () => {
    const { unmount } = render(
      <LohnApplicantProfileSection profile={profile({ currentStatus: "employed", currentEmployerName: "Werk GmbH", currentEmploymentType: "part_time" })} />,
    );
    expect(rowValue("Beschäftigung", "Beschäftigungsumfang")).toBe("Teilzeit");
    unmount();
    render(<LohnApplicantProfileSection profile={profile({ currentStatus: "employed", currentEmployerName: null, currentEmploymentType: null })} />);
    expect(rowValue("Beschäftigung", "Arbeitgeber")).toBe("Nicht angegeben");
    expect(rowValue("Beschäftigung", "Beschäftigungsumfang")).toBe("Nicht angegeben");
  });

  test("Werkstudent shows the employer but no Beschäftigungsumfang", () => {
    render(
      <LohnApplicantProfileSection
        profile={profile({ currentStatus: "working_student", currentEmployerName: "Uni Shop GmbH", currentEmploymentType: "full_time" })}
      />,
    );
    expect(rowValue("Beschäftigung", "Aktueller Status")).toBe("Werkstudent");
    expect(rowValue("Beschäftigung", "Arbeitgeber")).toBe("Uni Shop GmbH");
    expect(hasRow("Beschäftigung", "Beschäftigungsumfang")).toBe(false);
  });

  test("apprentice shows Ausbildungsbetrieb (NULL: Nicht angegeben), no employer rows", () => {
    const { unmount } = render(
      <LohnApplicantProfileSection profile={profile({ currentStatus: "apprentice", apprenticeshipCompanyName: "Lehrbetrieb KG", currentEmployerName: "stale" })} />,
    );
    expect(rowValue("Beschäftigung", "Aktueller Status")).toBe("Auszubildende/r");
    expect(rowValue("Beschäftigung", "Ausbildungsbetrieb")).toBe("Lehrbetrieb KG");
    expect(hasRow("Beschäftigung", "Arbeitgeber")).toBe(false);
    expect(screen.queryByText("stale")).toBeNull();
    unmount();
    render(<LohnApplicantProfileSection profile={profile({ currentStatus: "apprentice", apprenticeshipCompanyName: null })} />);
    expect(rowValue("Beschäftigung", "Ausbildungsbetrieb")).toBe("Nicht angegeben");
  });

  test("other shows Sonstiger Status (NULL: Nicht angegeben)", () => {
    const { unmount } = render(<LohnApplicantProfileSection profile={profile({ currentStatus: "other", otherCurrentStatus: "Elternzeit" })} />);
    expect(rowValue("Beschäftigung", "Aktueller Status")).toBe("Sonstiges");
    expect(rowValue("Beschäftigung", "Sonstiger Status")).toBe("Elternzeit");
    unmount();
    render(<LohnApplicantProfileSection profile={profile({ currentStatus: "other", otherCurrentStatus: null })} />);
    expect(rowValue("Beschäftigung", "Sonstiger Status")).toBe("Nicht angegeben");
  });

  test.each([
    ["school_student", "Schüler/in"],
    ["university_student", "Student/in"],
    ["job_seeking", "Arbeitssuchend"],
  ] as const)("status %s reads %s with no employer/apprentice/other rows", (status, label) => {
    render(<LohnApplicantProfileSection profile={profile({ currentStatus: status, currentEmployerName: "stale GmbH" })} />);
    expect(rowValue("Beschäftigung", "Aktueller Status")).toBe(label);
    for (const row of ["Arbeitgeber", "Beschäftigungsumfang", "Ausbildungsbetrieb", "Sonstiger Status"]) {
      expect(hasRow("Beschäftigung", row)).toBe(false);
    }
    expect(screen.queryByText("stale GmbH")).toBeNull();
  });

  // Every status-specific value is seeded (stale) at once, so a row that
  // leaks under the wrong status shows up here.
  const STATUS_CHILD_ROWS = ["Arbeitgeber", "Beschäftigungsumfang", "Ausbildungsbetrieb", "Sonstiger Status"];
  test.each([
    [null, "Noch nicht angegeben", []],
    ["employed", "Hauptbeschäftigung", ["Arbeitgeber", "Beschäftigungsumfang"]],
    ["working_student", "Werkstudent", ["Arbeitgeber"]],
    ["apprentice", "Auszubildende/r", ["Ausbildungsbetrieb"]],
    ["university_student", "Student/in", []],
    ["school_student", "Schüler/in", []],
    ["job_seeking", "Arbeitssuchend", []],
    ["other", "Sonstiges", ["Sonstiger Status"]],
  ] as const)("status %s: only its own child rows appear, stale values of other statuses never leak", (status, label, expected) => {
    render(
      <LohnApplicantProfileSection
        profile={profile({
          currentStatus: status,
          currentEmployerName: "Stale Employer GmbH",
          currentEmploymentType: "full_time",
          apprenticeshipCompanyName: "Stale Lehrbetrieb KG",
          otherCurrentStatus: "Stale Sonstiges",
        })}
      />,
    );
    expect(rowValue("Beschäftigung", "Aktueller Status")).toBe(label);
    for (const row of STATUS_CHILD_ROWS) {
      expect(hasRow("Beschäftigung", row), row).toBe((expected as readonly string[]).includes(row));
    }
    const values: Record<string, string> = {
      Arbeitgeber: "Stale Employer GmbH",
      Beschäftigungsumfang: "Vollzeit",
      Ausbildungsbetrieb: "Stale Lehrbetrieb KG",
      "Sonstiger Status": "Stale Sonstiges",
    };
    for (const row of STATUS_CHILD_ROWS) {
      if (!(expected as readonly string[]).includes(row)) {
        expect(within(card("Beschäftigung")).queryByText(values[row])).toBeNull();
      }
    }
  });

  test("an unknown future status value is shown as stored, not hidden", () => {
    render(
      <LohnApplicantProfileSection
        profile={profile({ currentStatus: "retired" as unknown as LohnApplicantProfile["currentStatus"] })}
      />,
    );
    expect(rowValue("Beschäftigung", "Aktueller Status")).toBe("retired");
  });

  test("historical applicant: every answer reads (Noch) nicht angegeben, nothing defaults to Nein", () => {
    render(<LohnApplicantProfileSection profile={profile(HISTORICAL)} />);
    expect(rowValue("Beschäftigung", "Aktueller Status")).toBe("Noch nicht angegeben");
    expect(rowValue("Beschäftigung", "Nebenbeschäftigung")).toBe("Nicht angegeben");
    expect(rowValue("Beschäftigung", "Vorbeschäftigung über Personaldienstleister (letzte 18 Monate)")).toBe("Nicht angegeben");
    expect(rowValue("Beschäftigung", "Kurzfristige Beschäftigung")).toBe("Nicht angegeben");
    expect(rowValue("Beschäftigung", "Frühestmöglicher Eintrittstermin")).toBe("Nicht angegeben");
    expect(within(card("Beschäftigung")).queryByText("Nein")).toBeNull();
    for (const row of ["Arbeitgeber", "Beschäftigungsumfang", "Art der Nebenbeschäftigung", "Von", "Bis"]) {
      expect(hasRow("Beschäftigung", row)).toBe(false);
    }
  });

  describe("Nebenbeschäftigung", () => {
    test("NULL: Nicht angegeben and stale children suppressed", () => {
      render(
        <LohnApplicantProfileSection
          profile={profile({ hasSecondaryEmployment: null, secondaryEmploymentType: "other", secondaryEmploymentOther: "stale" })}
        />,
      );
      expect(rowValue("Beschäftigung", "Nebenbeschäftigung")).toBe("Nicht angegeben");
      expect(hasRow("Beschäftigung", "Art der Nebenbeschäftigung")).toBe(false);
      expect(hasRow("Beschäftigung", "Sonstige Nebenbeschäftigung")).toBe(false);
      expect(screen.queryByText("stale")).toBeNull();
    });

    test("false: Nein and stale children suppressed", () => {
      render(
        <LohnApplicantProfileSection
          profile={profile({ hasSecondaryEmployment: false, secondaryEmploymentType: "mini_job", secondaryEmploymentOther: "stale" })}
        />,
      );
      expect(rowValue("Beschäftigung", "Nebenbeschäftigung")).toBe("Nein");
      expect(hasRow("Beschäftigung", "Art der Nebenbeschäftigung")).toBe(false);
      expect(screen.queryByText("stale")).toBeNull();
    });

    test("true: Ja with the type; Sonstige only for other", () => {
      const { unmount } = render(
        <LohnApplicantProfileSection profile={profile({ hasSecondaryEmployment: true, secondaryEmploymentType: "mini_job", secondaryEmploymentOther: "stale" })} />,
      );
      expect(rowValue("Beschäftigung", "Nebenbeschäftigung")).toBe("Ja");
      expect(rowValue("Beschäftigung", "Art der Nebenbeschäftigung")).toBe("Minijob");
      expect(hasRow("Beschäftigung", "Sonstige Nebenbeschäftigung")).toBe(false);
      unmount();
      render(
        <LohnApplicantProfileSection profile={profile({ hasSecondaryEmployment: true, secondaryEmploymentType: "other", secondaryEmploymentOther: "Nachhilfe" })} />,
      );
      expect(rowValue("Beschäftigung", "Art der Nebenbeschäftigung")).toBe("Sonstiges");
      expect(rowValue("Beschäftigung", "Sonstige Nebenbeschäftigung")).toBe("Nachhilfe");
    });

    test("true with a type: the employer / training company row; historical full_time reads Vollzeit with Nicht angegeben", () => {
      const { unmount } = render(
        <LohnApplicantProfileSection
          profile={profile({ hasSecondaryEmployment: true, secondaryEmploymentType: "part_time", secondaryEmployerName: "Neben GmbH" })}
        />,
      );
      expect(rowValue("Beschäftigung", "Arbeitgeber / Ausbildungsbetrieb (Nebenbeschäftigung)")).toBe("Neben GmbH");
      unmount();
      render(
        <LohnApplicantProfileSection
          profile={profile({ hasSecondaryEmployment: true, secondaryEmploymentType: "full_time", secondaryEmployerName: null })}
        />,
      );
      expect(rowValue("Beschäftigung", "Art der Nebenbeschäftigung")).toBe("Vollzeit");
      expect(rowValue("Beschäftigung", "Arbeitgeber / Ausbildungsbetrieb (Nebenbeschäftigung)")).toBe("Nicht angegeben");
    });

    test("false / NULL: no employer row and a stale stored name is suppressed", () => {
      render(
        <LohnApplicantProfileSection
          profile={profile({ hasSecondaryEmployment: false, secondaryEmploymentType: "mini_job", secondaryEmployerName: "stale GmbH" })}
        />,
      );
      expect(hasRow("Beschäftigung", "Arbeitgeber / Ausbildungsbetrieb (Nebenbeschäftigung)")).toBe(false);
      expect(screen.queryByText("stale GmbH")).toBeNull();
    });

    test("a short_term Nebenbeschäftigung is not confused with the annual kurzfristige Beschäftigung question", () => {
      render(
        <LohnApplicantProfileSection
          profile={profile({
            hasSecondaryEmployment: true,
            secondaryEmploymentType: "short_term",
            hadShortTermEmploymentThisYear: false,
            shortTermEmploymentYear: 2026,
          })}
        />,
      );
      expect(rowValue("Beschäftigung", "Art der Nebenbeschäftigung")).toBe("Kurzfristige Beschäftigung");
      expect(rowValue("Beschäftigung", "Kurzfristige Beschäftigung im Jahr 2026")).toBe("Nein");
    });
  });

  describe("Personaldienstleister", () => {
    const AGENCY = {
      priorAgencyEmployerName: "ZA AG",
      priorAgencyFrom: "2025-01-15",
      priorAgencyTo: "2025-03-31",
      priorAgencyClientName: "Kunde GmbH",
    };
    const LABEL = "Vorbeschäftigung über Personaldienstleister (letzte 18 Monate)";

    test("true: Ja with employer, German dates and client", () => {
      render(<LohnApplicantProfileSection profile={profile({ hadTempAgencyEmployment18m: true, ...AGENCY })} />);
      expect(rowValue("Beschäftigung", LABEL)).toBe("Ja");
      expect(rowValue("Beschäftigung", "Arbeitgeber (Personaldienstleister)")).toBe("ZA AG");
      expect(rowValue("Beschäftigung", "Von")).toBe("15.01.2025");
      expect(rowValue("Beschäftigung", "Bis")).toBe("31.03.2025");
      expect(rowValue("Beschäftigung", "Kunde / Einsatzbetrieb")).toBe("Kunde GmbH");
    });

    test.each([
      [false, "Nein"],
      [null, "Nicht angegeben"],
    ] as const)("%s: %s and stale children suppressed", (answer, label) => {
      render(<LohnApplicantProfileSection profile={profile({ hadTempAgencyEmployment18m: answer, ...AGENCY })} />);
      expect(rowValue("Beschäftigung", LABEL)).toBe(label);
      for (const row of ["Arbeitgeber (Personaldienstleister)", "Von", "Bis", "Kunde / Einsatzbetrieb"]) {
        expect(hasRow("Beschäftigung", row)).toBe(false);
      }
      expect(screen.queryByText("ZA AG")).toBeNull();
    });

    test("an old period is shown as stored — the 18-month window is never re-evaluated", () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2030-06-01T12:00:00Z"));
      render(
        <LohnApplicantProfileSection
          profile={profile({ hadTempAgencyEmployment18m: true, ...AGENCY, priorAgencyFrom: "2020-01-01", priorAgencyTo: "2020-02-01" })}
        />,
      );
      expect(rowValue("Beschäftigung", LABEL)).toBe("Ja");
      expect(rowValue("Beschäftigung", "Von")).toBe("01.01.2020");
    });
  });

  describe("Kurzfristige Beschäftigung", () => {
    test("NULL: no year is invented", () => {
      render(<LohnApplicantProfileSection profile={profile({ hadShortTermEmploymentThisYear: null, shortTermEmploymentYear: null })} />);
      expect(rowValue("Beschäftigung", "Kurzfristige Beschäftigung")).toBe("Nicht angegeben");
      expect(within(card("Beschäftigung")).queryByText(/Kurzfristige Beschäftigung im Jahr/)).toBeNull();
    });

    test("false: Nein with the stored year", () => {
      render(<LohnApplicantProfileSection profile={profile({ hadShortTermEmploymentThisYear: false, shortTermEmploymentYear: 2026 })} />);
      expect(rowValue("Beschäftigung", "Kurzfristige Beschäftigung im Jahr 2026")).toBe("Nein");
    });

    test("true: Ja, N Tage / Ja, 1 Tag", () => {
      const { unmount } = render(
        <LohnApplicantProfileSection profile={profile({ hadShortTermEmploymentThisYear: true, shortTermEmploymentDays: 11, shortTermEmploymentYear: 2026 })} />,
      );
      expect(rowValue("Beschäftigung", "Kurzfristige Beschäftigung im Jahr 2026")).toBe("Ja, 11 Tage");
      unmount();
      render(
        <LohnApplicantProfileSection profile={profile({ hadShortTermEmploymentThisYear: true, shortTermEmploymentDays: 1, shortTermEmploymentYear: 2026 })} />,
      );
      expect(rowValue("Beschäftigung", "Kurzfristige Beschäftigung im Jahr 2026")).toBe("Ja, 1 Tag");
    });

    test("uses the STORED year, never the current one", () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2027-02-01T12:00:00Z"));
      render(
        <LohnApplicantProfileSection profile={profile({ hadShortTermEmploymentThisYear: true, shortTermEmploymentDays: 5, shortTermEmploymentYear: 2026 })} />,
      );
      expect(rowValue("Beschäftigung", "Kurzfristige Beschäftigung im Jahr 2026")).toBe("Ja, 5 Tage");
      expect(screen.queryByText(/2027/)).toBeNull();
    });
  });

  test("Frühestmöglicher Eintrittstermin is German-formatted", () => {
    render(<LohnApplicantProfileSection profile={profile({ desiredStartDate: "2026-11-01" })} />);
    expect(rowValue("Beschäftigung", "Frühestmöglicher Eintrittstermin")).toBe("01.11.2026");
  });
});

describe("Steuer", () => {
  test("renders the full Steuer-ID (not masked)", () => {
    render(<LohnApplicantProfileSection profile={profile()} />);
    expect(rowValue("Steuer", "Steuer-ID")).toBe(TAX_ID);
    expect(screen.queryByText(/•/)).toBeNull();
  });

  test("NULL: Nicht angegeben", () => {
    render(<LohnApplicantProfileSection profile={profile({ taxId: null })} />);
    expect(rowValue("Steuer", "Steuer-ID")).toBe("Nicht angegeben");
  });
});

describe("Versicherung", () => {
  test("the card is headed Versicherung while the SV-Nr row keeps its own label", () => {
    render(<LohnApplicantProfileSection profile={profile()} />);
    expect(screen.queryByRole("region", { name: "Sozialversicherung" })).toBeNull();
    expect(hasRow("Versicherung", "Sozialversicherungsnummer")).toBe(true);
  });

  test("renders the full SV-Nr and the controlled insurance labels", () => {
    render(<LohnApplicantProfileSection profile={profile({ insuranceType: "privat", insuranceStatus: "family" })} />);
    expect(rowValue("Versicherung", "Sozialversicherungsnummer")).toBe(SSN);
    expect(rowValue("Versicherung", "Versicherungsart")).toBe("Privat versichert");
    expect(rowValue("Versicherung", "Versicherungsstatus")).toBe("Familienversichert");
    expect(rowValue("Versicherung", "Krankenkasse")).toBe("AOK");
  });

  test("gesetzlich / self labels", () => {
    render(<LohnApplicantProfileSection profile={profile()} />);
    expect(rowValue("Versicherung", "Versicherungsart")).toBe("Gesetzlich versichert");
    expect(rowValue("Versicherung", "Versicherungsstatus")).toBe("Selbst versichert");
  });

  test("NULL: every row reads Nicht angegeben", () => {
    render(<LohnApplicantProfileSection profile={profile(HISTORICAL)} />);
    for (const row of ["Sozialversicherungsnummer", "Versicherungsart", "Versicherungsstatus", "Krankenkasse"]) {
      expect(rowValue("Versicherung", row)).toBe("Nicht angegeben");
    }
  });
});

describe("LohnApplicantProfileSection - Bank card (BANK-02)", () => {
  function bank(overrides: Partial<LohnApplicantBank> = {}): LohnApplicantBank {
    return {
      accountHolder: "Erika Mustermann",
      iban: "DE89370400440532013000",
      bankIdentification: EMPTY_STORED_BANK_IDENTIFICATION,
      ...overrides,
    };
  }

  test("shows Kontoinhaber, IBAN, Bankname and BIC", () => {
    render(<LohnApplicantProfileSection profile={profile()} bank={bank()} />);

    expect(rowValue("Bank", "Kontoinhaber")).toBe("Erika Mustermann");
    expect(rowValue("Bank", "IBAN")).toBe("DE89 3704 0044 0532 0130 00");
    expect(rowValue("Bank", "Bankname")).toBe("Commerzbank");
    expect(rowValue("Bank", "BIC")).toBe("COBADEFFXXX");
  });

  test("sits between Beschäftigung and Steuer", () => {
    render(<LohnApplicantProfileSection profile={profile()} bank={bank()} />);

    expect(screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent)).toEqual([
      "Beschäftigung",
      "Bank",
      "Steuer",
      "Versicherung",
    ]);
  });

  test("is omitted when the bank section could not be loaded", () => {
    render(<LohnApplicantProfileSection profile={profile()} bank={null} />);

    expect(screen.queryByRole("heading", { name: "Bank" })).toBeNull();
  });

  test("uses the stored identification and shows neutral values when there is none", () => {
    const { rerender } = render(
      <LohnApplicantProfileSection
        profile={profile()}
        bank={bank({
          bankIdentification: {
            status: "identified",
            bankCode: "37040044",
            bankName: "Commerzbank (gespeichert)",
            bic: null,
            directoryVersion: "2026-09-07",
            identifiedAt: "2026-10-14T09:00:00Z",
          },
        })}
      />,
    );
    expect(rowValue("Bank", "Bankname")).toBe("Commerzbank (gespeichert)");
    expect(rowValue("Bank", "BIC")).toBe("Nicht veröffentlicht");

    rerender(<LohnApplicantProfileSection profile={profile()} bank={bank({ iban: "GB29NWBK60161331926819" })} />);
    expect(rowValue("Bank", "Bankname")).toBe("Nicht ermittelt (nur für deutsche IBANs)");
    expect(rowValue("Bank", "BIC")).toBe("–");

    rerender(<LohnApplicantProfileSection profile={profile()} bank={bank({ iban: "DE37999999990123456789" })} />);
    expect(rowValue("Bank", "Bankname")).toBe("Bank nicht automatisch erkannt");
  });

  test("a missing account holder and IBAN read 'Nicht angegeben' with neutral bank rows", () => {
    render(<LohnApplicantProfileSection profile={profile()} bank={bank({ accountHolder: null, iban: null })} />);

    expect(rowValue("Bank", "Kontoinhaber")).toBe("Nicht angegeben");
    expect(rowValue("Bank", "IBAN")).toBe("Nicht angegeben");
    expect(rowValue("Bank", "Bankname")).toBe("–");
  });

  test("the Bank card is read-only: the bank section is corrected through the existing Bankverbindung card, never twice", () => {
    const edit = {
      wrap: (section: string, node: React.ReactNode) => <div data-testid={`wrap-${section}`}>{node}</div>,
      action: <button type="button">Bearbeiten</button>,
    };
    render(<LohnApplicantProfileSection profile={profile()} bank={bank()} edit={edit as never} />);

    // Beschäftigung, Steuer and Versicherung are editable; the Bank card is not wrapped and has no button of its own
    expect(screen.queryByTestId("wrap-bank")).toBeNull();
    expect(within(card("Bank")).queryByRole("button", { name: "Bearbeiten" })).toBeNull();
    expect(screen.getByTestId("wrap-tax")).toBeInTheDocument();
  });
});

