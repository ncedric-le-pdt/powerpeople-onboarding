import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import {
  CURRENT_FORM_CATALOG,
  FORM_CATALOG_2026_10_26_V1,
  FORM_CATALOG_2026_10_26_V2,
  FORM_VERSION_2026_10_26_V1,
  FORM_VERSION_2026_10_26_V2,
  FORM_CATALOG_2026_11_01_V3,
  FORM_VERSION_2026_11_01_V3,
  FORM_CATALOG_2026_11_05_V4,
  FORM_VERSION_2026_11_05_V4,
  FORM_CATALOG_2026_12_04_V5,
  FORM_VERSION_2026_12_04_V5,
  HAS_SECONDARY_QUESTION_V4,
  SHORT_TERM_DAYS_QUESTION_V4,
  TAX_ID_OTHER_EMPLOYER_QUESTION_V4,
  INFORMATION_CORRECT_WORDING_V3,
  ONBOARDING_FORM_VERSION,
  RELEASED_FORM_CATALOGS,
  type CatalogField,
  type CatalogOption,
  type CatalogRule,
  type FormCatalog,
} from "@/lib/onboarding/form-catalog";
import { catalogCanonicalText, catalogSha256 } from "@/lib/onboarding/form-catalog-hash";
import { PRIVACY_NOTICE_URL, PRIVACY_NOTICE_VERSION } from "@/lib/config/onboarding-legal";
import {
  GENDER_OPTIONS,
  MARITAL_STATUS_DISPLAY_OPTIONS,
  MARITAL_STATUS_OPTIONS,
  SALUTATION_OPTIONS,
  BRANCH_OPTIONS,
} from "@/lib/onboarding/personal-data-options";
import {
  CURRENT_EMPLOYMENT_TYPE_OPTIONS,
  CURRENT_STATUS_OPTIONS,
  EMPLOYER_STATUSES,
  SECONDARY_EMPLOYMENT_TYPE_DISPLAY_OPTIONS,
  SECONDARY_EMPLOYMENT_TYPE_OPTIONS,
} from "@/lib/onboarding/employment-options";
import { INSURANCE_STATUS_OPTIONS, INSURANCE_TYPE_OPTIONS } from "@/lib/onboarding/additional-info-options";
import { BANK_NOT_APPLICABLE_LABEL, BANK_NOT_FOUND_LABEL, BANK_NO_BIC_LABEL } from "@/lib/bank/types";

// Pinned hashes of RELEASED catalog versions. A released version is immutable:
// if one of these fails, the catalog was edited — create a new version instead.
const PINNED_CATALOG_SHA256: Record<string, string> = {
  "2026-10-26-v1": "09236a43fa562780b45167b1a8a025d4894ad3c9d3c761676f7e4db9085dfdfe",
  "2026-10-26-v2": "fc19b81d62bd3b5717fe4fd1df2d0c5c925e93c6c2fc7fdb51d6d95fd783fe28",
  "2026-11-01-v3": "f526f3e92b5a223a1a4a19042e37051c40e8955edc09d964547116cbd5955e6c",
  "2026-11-05-v4": "7fd3c11d739a5b16db2a2a748d2e4512fc7d7eec65ebd17d786bde0e31c7c28b",
  "2026-12-04-v5": "b28810743e92e4ab786d1398cb24b4e692d29c5715c2d3711b48aa26a20d79ce",
};

const ROOT = process.cwd();
const read = (relative: string) => readFileSync(path.join(ROOT, relative), "utf8");
const normalize = (text: string) => text.replace(/\s+/g, " ");

const allFields = (catalog: FormCatalog): CatalogField[] => catalog.sections.flatMap((section) => section.fields);

function ruleFieldIds(rule: CatalogRule): string[] {
  if ("all" in rule) return rule.all.flatMap(ruleFieldIds);
  if ("any" in rule) return rule.any.flatMap(ruleFieldIds);
  return [rule.field];
}

describe("released catalogs are immutable", () => {
  test("the current version constant is a released version", () => {
    expect(RELEASED_FORM_CATALOGS.map((entry) => entry.version)).toContain(ONBOARDING_FORM_VERSION);
  });

  test.each(RELEASED_FORM_CATALOGS.map((entry) => [entry.version, entry.catalog] as const))(
    "%s hashes to its pinned value",
    (version, catalog) => {
      expect(PINNED_CATALOG_SHA256[version]).toBeDefined();
      expect(catalogSha256(catalog)).toBe(PINNED_CATALOG_SHA256[version]);
    },
  );

  test("the hash is SHA-256 over the UTF-8 bytes of the canonical text", () => {
    const text = catalogCanonicalText(FORM_CATALOG_2026_10_26_V1);
    expect(createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex")).toBe(
      catalogSha256(FORM_CATALOG_2026_10_26_V1),
    );
  });

  test("the canonical text survives a JSON round trip unchanged", () => {
    const text = catalogCanonicalText(FORM_CATALOG_2026_10_26_V1);
    expect(JSON.parse(text)).toEqual(JSON.parse(JSON.stringify(FORM_CATALOG_2026_10_26_V1)));
  });
});

describe("catalog structure", () => {
  const catalog = FORM_CATALOG_2026_10_26_V1;
  const fields = allFields(catalog);

  test("field ids are unique and namespaced", () => {
    const ids = fields.map((field) => field.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) {
      expect(id).toMatch(/^[a-z_]+\.[a-z_]+$/);
    }
  });

  test("every group reference resolves inside its own section", () => {
    for (const section of catalog.sections) {
      const groupIds = new Set((section.groups ?? []).map((group) => group.id));
      for (const field of section.fields) {
        if (field.group !== undefined) {
          expect(groupIds.has(field.group)).toBe(true);
        }
      }
    }
  });

  test("applicability rules only reference EARLIER fields (evaluation order is catalog order)", () => {
    const order = new Map(fields.map((field, index) => [field.id, index]));
    for (const field of fields) {
      if (!field.applies_when) continue;
      for (const referenced of ruleFieldIds(field.applies_when)) {
        expect(order.has(referenced)).toBe(true);
        expect(order.get(referenced)!).toBeLessThan(order.get(field.id)!);
      }
    }
  });

  test("enum fields carry options, others do not; option values are unique", () => {
    for (const field of fields) {
      if (field.type === "enum") {
        expect(field.options?.length ?? 0).toBeGreaterThan(0);
        const values = [...(field.options ?? []), ...(field.legacy_options ?? [])].map((option) => option.value);
        expect(new Set(values).size).toBe(values.length);
      } else {
        expect(field.options).toBeUndefined();
        expect(field.legacy_options).toBeUndefined();
      }
    }
  });

  test("sensitive fields are exactly IBAN, Steuer-ID and Sozialversicherungsnummer", () => {
    expect(fields.filter((field) => field.sensitivity).map((field) => field.id)).toEqual([
      "bank.iban",
      "bank.tax_id",
      "bank.social_security_number",
    ]);
  });

  test("legacy employment columns are not part of the applicant questionnaire", () => {
    const columns = fields.map((field) => field.source.column);
    for (const legacy of ["preferred_employment_type", "weekly_hours", "employment_priority"]) {
      expect(columns).not.toContain(legacy);
    }
  });

  test("Standort and the registration phone ARE part of the catalog", () => {
    const ids = fields.map((field) => field.id);
    expect(ids).toContain("personal.branch");
    expect(ids).toContain("registration.phone");
  });

  test("exactly three declarations; 'Datenschutz' is a heading of the privacy declaration, not a fourth one", () => {
    expect(catalog.declarations.map((declaration) => declaration.id)).toEqual([
      "declaration.information_correct",
      "declaration.document_authenticity",
      "declaration.privacy_notice",
    ]);
    expect(catalog.declarations[2].group_heading).toBe("Datenschutz");
    for (const declaration of catalog.declarations) {
      const segmentsText = declaration.wording_segments.map((segment) => ("t" in segment ? segment.t : segment.link)).join("");
      expect(segmentsText).toBe(declaration.wording_plain);
    }
  });
});

describe("privacy notice binding", () => {
  test("the catalog refers to the privacy notice the application currently shows", () => {
    expect(FORM_CATALOG_2026_10_26_V1.privacy_notice.version).toBe(PRIVACY_NOTICE_VERSION);
    expect(FORM_CATALOG_2026_10_26_V1.privacy_notice.document_path).toBe(PRIVACY_NOTICE_URL);
    const link = FORM_CATALOG_2026_10_26_V1.declarations[2].wording_segments.find((segment) => "link" in segment);
    expect(link && "href" in link ? link.href : null).toBe(PRIVACY_NOTICE_URL);
  });

  test("the pinned document hash equals the SHA-256 of the static privacy PDF", () => {
    const file = path.join(ROOT, "public", FORM_CATALOG_2026_10_26_V1.privacy_notice.document_path);
    const actual = createHash("sha256").update(readFileSync(file)).digest("hex");
    expect(FORM_CATALOG_2026_10_26_V1.privacy_notice.document_sha256).toBe(actual);
  });
});

describe("options equal the lists the forms use today (v1 is the deployed wording)", () => {
  const optionsOf = (id: string) => allFields(FORM_CATALOG_2026_10_26_V1).find((field) => field.id === id)!;
  const plain = (options: readonly CatalogOption[]) => options.map(({ value, label }) => ({ value, label }));
  const minus = (all: readonly CatalogOption[], offered: readonly CatalogOption[]) =>
    plain(all.filter((option) => !offered.some((o) => o.value === option.value)));

  test("personal data", () => {
    expect(optionsOf("personal.salutation").options).toEqual(plain(SALUTATION_OPTIONS));
    expect(optionsOf("personal.gender").options).toEqual(plain(GENDER_OPTIONS));
    // v1 to v4 were released with five branches; the current list is checked against v5 below.
    expect(optionsOf("personal.branch").options!.map((option) => option.value)).toEqual([
      "Mannheim",
      "Hannover",
      "Stuttgart",
      "Frankfurt",
      "Berlin",
    ]);
    expect(optionsOf("personal.marital_status").options).toEqual(plain(MARITAL_STATUS_OPTIONS));
    expect(optionsOf("personal.marital_status").legacy_options).toEqual(
      minus(MARITAL_STATUS_DISPLAY_OPTIONS, MARITAL_STATUS_OPTIONS),
    );
  });

  test("employment", () => {
    expect(optionsOf("employment.current_status").options).toEqual(plain(CURRENT_STATUS_OPTIONS));
    expect(optionsOf("employment.current_employment_type").options).toEqual(plain(CURRENT_EMPLOYMENT_TYPE_OPTIONS));
    expect(optionsOf("employment.secondary_type").options).toEqual(plain(SECONDARY_EMPLOYMENT_TYPE_OPTIONS));
    expect(optionsOf("employment.secondary_type").legacy_options).toEqual(
      minus(SECONDARY_EMPLOYMENT_TYPE_DISPLAY_OPTIONS, SECONDARY_EMPLOYMENT_TYPE_OPTIONS),
    );
  });

  test("additional info", () => {
    expect(optionsOf("additional.insurance_type").options).toEqual(plain(INSURANCE_TYPE_OPTIONS));
    expect(optionsOf("additional.insurance_status").options).toEqual(plain(INSURANCE_STATUS_OPTIONS));
  });
});

// The catalog is the recorded WORDING of what the applicant saw. These static
// checks pin it to the live form components: a wording change in a form that is
// not accompanied by a new catalog version fails here.
describe("catalog wording equals the wording in the applicant forms", () => {
  const SECTION_SOURCES: Record<string, string> = {
    registration: "components/start-form.tsx",
    personal_data: "components/onboarding/personal-data-form.tsx",
    address_contact: "components/onboarding/address-form.tsx",
    employment: "components/onboarding/employment-form.tsx",
    bank_tax: "components/onboarding/bank-details-form.tsx",
    additional_info: "components/onboarding/additional-info-form.tsx",
  };

  // {year} appears as ${dateContext.year} inside template-literal attributes and
  // as {dateContext.year} inside JSX text; {window_start} as {windowStartLabel}.
  const variants = (text: string): string[] => [
    text,
    text.replace(/\{year\}/g, "${dateContext.year}").replace(/\{window_start\}/g, "${windowStartLabel}"),
    text.replace(/\{year\}/g, "{dateContext.year}").replace(/\{window_start\}/g, "{windowStartLabel}"),
  ];
  const appears = (source: string, text: string) => variants(normalize(text)).some((variant) => source.includes(variant));

  // The live forms render the CURRENT catalog; released versions are pinned by hash above.
  for (const section of CURRENT_FORM_CATALOG.sections) {
    const file = SECTION_SOURCES[section.id];

    test(`${section.id}: every label, hint, group heading and helper text appears in ${file}`, () => {
      const source = normalize(read(file));
      for (const field of section.fields) {
        // A derived field is a recorded FACT, not a question: it has no wording in any form.
        if (field.kind === "derived") continue;
        expect(appears(source, `"${field.label}"`) || appears(source, field.label), `label of ${field.id}`).toBe(true);
        if (field.hint) {
          expect(appears(source, field.hint), `hint of ${field.id}`).toBe(true);
        }
      }
      if (section.intro) {
        expect(appears(source, section.intro), `intro of ${section.id}`).toBe(true);
      }
      for (const group of section.groups ?? []) {
        expect(appears(source, group.heading), `heading ${group.id}`).toBe(true);
        if (group.help) {
          expect(appears(source, group.help), `help ${group.id}`).toBe(true);
        }
      }
    });

    if (section.id !== "registration") {
      test(`${section.id}: the page heading equals the section title`, () => {
        expect(normalize(read(file))).toContain(section.title);
      });
    }
  }

  test("the Review form renders the declarations FROM the catalog and holds no second copy of their wording", () => {
    const source = normalize(read("components/onboarding/review-form.tsx"));
    expect(source).toContain("CURRENT_FORM_CATALOG");
    for (const declaration of CURRENT_FORM_CATALOG.declarations) {
      expect(source, declaration.id).not.toContain(normalize(declaration.wording_plain));
      for (const segment of declaration.wording_segments) {
        if ("t" in segment && segment.t.trim().length > 12) {
          expect(source, declaration.id).not.toContain(normalize(segment.t.trim()));
        }
      }
      if (declaration.group_heading) {
        expect(source).not.toContain(`>${declaration.group_heading}</h2>`);
      }
      if (declaration.group_help) {
        expect(source).not.toContain(declaration.group_help);
      }
    }
  });

  test("v1 and v2 carry the original confirmations; v3 only rewords information_correct", () => {
    for (const entry of RELEASED_FORM_CATALOGS) {
      expect(entry.catalog.privacy_notice).toEqual(FORM_CATALOG_2026_10_26_V1.privacy_notice);
      const reworded = [FORM_VERSION_2026_11_01_V3, FORM_VERSION_2026_11_05_V4, FORM_VERSION_2026_12_04_V5];
      if (reworded.includes(entry.version)) continue;
      expect(entry.catalog.declarations).toEqual(FORM_CATALOG_2026_10_26_V1.declarations);
    }
    expect(FORM_CATALOG_2026_10_26_V2.declarations).toEqual(FORM_CATALOG_2026_10_26_V1.declarations);
  });

  test("v3 information_correct has exactly the approved wording; the other declarations are unchanged", () => {
    expect(INFORMATION_CORRECT_WORDING_V3).toBe(
      "Ich bestätige, dass ich die vorstehenden Angaben selbst gemacht habe und die Angaben vollständig und richtig sind. Eventuelle Änderungen müssen umgehend der power people GmbH mitgeteilt werden.",
    );
    const [first, ...rest] = FORM_CATALOG_2026_11_01_V3.declarations;
    expect(first.id).toBe("declaration.information_correct");
    expect(first.wording_plain).toBe(INFORMATION_CORRECT_WORDING_V3);
    expect(first.wording_segments).toEqual([{ t: INFORMATION_CORRECT_WORDING_V3 }]);
    expect(rest).toEqual(FORM_CATALOG_2026_10_26_V1.declarations.slice(1));
  });

  test("v3 differs from v2 only in that declaration", () => {
    const strip = (catalog: FormCatalog) => ({ ...catalog, declarations: catalog.declarations.slice(1) });
    expect(strip(FORM_CATALOG_2026_11_01_V3)).toEqual(strip(FORM_CATALOG_2026_10_26_V2));
  });
});

// Applicability pinned to the forms' visibility expressions.
describe("catalog applicability equals the forms' visibility conditions", () => {
  const employment = normalize(read("components/onboarding/employment-form.tsx"));
  const additional = normalize(read("components/onboarding/additional-info-form.tsx"));
  const rule = (id: string) => allFields(FORM_CATALOG_2026_10_26_V1).find((field) => field.id === id)!.applies_when;

  test("the form conditions are the expected expressions", () => {
    const expressions = [
      'const showOtherCurrentStatus = currentStatus === "other";',
      'const showApprenticeshipCompanyName = currentStatus === "apprentice";',
      'const showSecondaryEmploymentType = hasSecondaryEmployment === "yes";',
      'const showSecondaryEmploymentOther = showSecondaryEmploymentType && secondaryEmploymentType === "other";',
      'const showSecondaryEmployerName = showSecondaryEmploymentType && (secondaryEmploymentType ?? "") !== "";',
      'const showCurrentEmployerName = EMPLOYER_STATUSES.has(currentStatus ?? "");',
      'const showCurrentEmploymentType = currentStatus === "employed";',
      'const showPriorAgencyDetails = hadTempAgencyEmployment18m === "yes";',
      'const showShortTermEmploymentDays = hadShortTermEmploymentThisYear === "yes";',
    ];
    for (const expression of expressions) {
      expect(employment, expression).toContain(expression);
    }
    expect(additional).toContain("const showPermitFields = isEuCitizen === false;");
  });

  test("EMPLOYER_STATUSES is exactly employed + working_student", () => {
    expect([...EMPLOYER_STATUSES].sort()).toEqual(["employed", "working_student"]);
  });

  test("the catalog rules encode those conditions", () => {
    expect(rule("employment.other_status")).toEqual({ field: "employment.current_status", eq: "other" });
    expect(rule("employment.apprenticeship_company")).toEqual({ field: "employment.current_status", eq: "apprentice" });
    expect(rule("employment.current_employer")).toEqual({
      field: "employment.current_status",
      in: [...EMPLOYER_STATUSES],
    });
    expect(rule("employment.current_employment_type")).toEqual({ field: "employment.current_status", eq: "employed" });
    expect(rule("employment.secondary_type")).toEqual({ field: "employment.has_secondary", eq: true });
    expect(rule("employment.secondary_other")).toEqual({
      all: [
        { field: "employment.has_secondary", eq: true },
        { field: "employment.secondary_type", eq: "other" },
      ],
    });
    expect(rule("employment.secondary_employer")).toEqual({
      all: [
        { field: "employment.has_secondary", eq: true },
        { field: "employment.secondary_type", answered: true },
      ],
    });
    for (const id of ["agency_name", "agency_from", "agency_to", "agency_client"]) {
      expect(rule(`employment.${id}`)).toEqual({ field: "employment.had_agency", eq: true });
    }
    expect(rule("employment.short_term_days")).toEqual({ field: "employment.had_short_term", eq: true });
    expect(rule("additional.residence_permit_valid_until")).toEqual({ field: "additional.is_eu_citizen", eq: false });
    expect(rule("additional.work_permit_valid_until")).toEqual({ field: "additional.is_eu_citizen", eq: false });
  });
});


describe("catalog 2026-10-26-v2 (bank identification)", () => {
  const v1Fields = FORM_CATALOG_2026_10_26_V1.sections.flatMap((section) => section.fields);
  const v2Fields = FORM_CATALOG_2026_10_26_V2.sections.flatMap((section) => section.fields);
  const BANK_FACT_IDS = [
    "bank.lookup_status",
    "bank.bank_code",
    "bank.bank_name",
    "bank.bic",
    "bank.lookup_source",
    "bank.directory_version",
    "bank.identified_at",
    "bank.identification_origin",
  ];

  test("v1 is untouched and v5 is the current version", () => {
    expect(ONBOARDING_FORM_VERSION).toBe(FORM_VERSION_2026_12_04_V5);
    expect(CURRENT_FORM_CATALOG).toBe(FORM_CATALOG_2026_12_04_V5);
    expect(RELEASED_FORM_CATALOGS.map((entry) => [entry.version, entry.legacyBound])).toEqual([
      [FORM_VERSION_2026_10_26_V1, true],
      [FORM_VERSION_2026_10_26_V2, false],
      [FORM_VERSION_2026_11_01_V3, false],
      [FORM_VERSION_2026_11_05_V4, false],
      [FORM_VERSION_2026_12_04_V5, false],
    ]);
  });

  test("v2 = v1 + exactly the bank identification facts, placed right after the IBAN", () => {
    expect(v2Fields.filter((field) => !BANK_FACT_IDS.includes(field.id))).toEqual(v1Fields);
    const ids = v2Fields.map((field) => field.id);
    expect(ids.slice(ids.indexOf("bank.iban") + 1, ids.indexOf("bank.iban") + 1 + BANK_FACT_IDS.length)).toEqual(BANK_FACT_IDS);
    expect(v2Fields).toHaveLength(v1Fields.length + BANK_FACT_IDS.length);
  });

  test("everything except the bank section is identical to v1", () => {
    const withoutBank = (catalog: typeof FORM_CATALOG_2026_10_26_V2) => ({
      ...catalog,
      sections: catalog.sections.filter((section) => section.id !== "bank_tax"),
    });
    expect(withoutBank(FORM_CATALOG_2026_10_26_V2)).toEqual(withoutBank(FORM_CATALOG_2026_10_26_V1));
  });

  test("the bank facts are recorded facts, never questions, and are never required", () => {
    for (const id of BANK_FACT_IDS) {
      const field = v2Fields.find((candidate) => candidate.id === id)!;
      expect(field.kind, id).toBe("derived");
      expect(field.required, id).toBeUndefined();
    }
  });

  test("the four situations are distinguishable: identified, not found, not applicable, not recorded", () => {
    const status = v2Fields.find((field) => field.id === "bank.lookup_status")!;
    expect(status.options?.map((option) => option.value)).toEqual(["identified", "not_found", "not_applicable"]);
    expect(status.empty_label).toBe("nicht erfasst"); // lookup_status absent = not recorded
    for (const id of ["bank.bank_code", "bank.bank_name", "bank.bic"]) {
      expect(v2Fields.find((field) => field.id === id)!.applies_when).toEqual({ field: "bank.lookup_status", eq: "identified" });
    }
    for (const id of ["bank.lookup_source", "bank.directory_version", "bank.identified_at", "bank.identification_origin"]) {
      expect(v2Fields.find((field) => field.id === id)!.applies_when).toEqual({ field: "bank.lookup_status", answered: true });
    }
  });

  test("the wording equals what the bank step shows and the BANK-02 labels", () => {
    const notice = normalize(read("components/onboarding/bank-identification-notice.tsx"));
    expect(notice).toContain('<dt className="text-brand-muted">Bank</dt>');
    expect(notice).toContain('<dt className="text-brand-muted">BIC</dt>');
    const status = v2Fields.find((field) => field.id === "bank.lookup_status")!;
    expect(status.options?.find((option) => option.value === "not_found")?.label).toBe(BANK_NOT_FOUND_LABEL);
    expect(status.options?.find((option) => option.value === "not_applicable")?.label).toBe(BANK_NOT_APPLICABLE_LABEL);
    expect(v2Fields.find((field) => field.id === "bank.bic")!.empty_label).toBe(BANK_NO_BIC_LABEL);
    expect(v2Fields.find((field) => field.id === "bank.bank_name")!.label).toBe("Bank");
    expect(v2Fields.find((field) => field.id === "bank.bic")!.label).toBe("BIC");
  });

  test("every source column is named in the BANK-02 / EIN-01C migrations (the integration tests prove the values flow)", () => {
    const migrations = [
      read("supabase/migrations/20261025100000_bank_identification.sql"),
      read("supabase/migrations/20261027090000_bank_identification_origin.sql"),
    ].join("\n");
    for (const id of BANK_FACT_IDS) {
      const column = v2Fields.find((field) => field.id === id)!.source.column;
      expect(migrations, column).toContain(`add column ${column}`.replace("add column", "").trim());
    }
  });

  test("the lookup source and origin values are the ones the database allows", () => {
    const migrations = read("supabase/migrations/20261025100000_bank_identification.sql") + read("supabase/migrations/20261027090000_bank_identification_origin.sql");
    const origin = v2Fields.find((field) => field.id === "bank.identification_origin")!;
    for (const option of origin.options ?? []) {
      expect(migrations).toContain(`'${option.value}'`);
    }
    expect(migrations).toContain("'bundesbank_blz'");
    for (const option of v2Fields.find((field) => field.id === "bank.lookup_status")!.options ?? []) {
      expect(migrations).toContain(`'${option.value}'`);
    }
  });

  test("the origin wording never claims the applicant saw or read the identification", () => {
    const origin = v2Fields.find((field) => field.id === "bank.identification_origin")!;
    for (const option of origin.options ?? []) {
      expect(option.label).not.toMatch(/gesehen|gelesen|bestätigt|angezeigt|zugestimmt/i);
    }
  });
});

describe("catalog 2026-11-05-v4 (Steuer-ID question, employment wording)", () => {
  const v3Fields = allFields(FORM_CATALOG_2026_11_01_V3);
  const v4Fields = allFields(FORM_CATALOG_2026_11_05_V4);
  const v4Field = (id: string) => v4Fields.find((field) => field.id === id)!;

  test("v3 keeps its original wording (the question and heading the released form showed)", () => {
    const v3 = (id: string) => v3Fields.find((field) => field.id === id)!;
    expect(v3("employment.has_secondary").label).toBe(
      "Sind Sie bereits beschäftigt oder üben Sie eine weitere Nebenbeschäftigung aus?",
    );
    expect(v3("employment.short_term_days").label).toBe("Anzahl der Tage im Jahr {year}");
    expect(v3Fields.some((field) => field.id === "bank.tax_id_other_employer")).toBe(false);
    const employment = FORM_CATALOG_2026_11_01_V3.sections.find((section) => section.id === "employment")!;
    expect(employment.groups!.find((group) => group.id === "secondary")!.heading).toBe("Nebenbeschäftigung");
  });

  test("the new question is a mandatory Ja/Nein boolean right after bank.tax_id", () => {
    const ids = v4Fields.map((field) => field.id);
    expect(ids[ids.indexOf("bank.tax_id") + 1]).toBe("bank.tax_id_other_employer");
    expect(v4Field("bank.tax_id_other_employer")).toEqual({
      id: "bank.tax_id_other_employer",
      label: TAX_ID_OTHER_EMPLOYER_QUESTION_V4,
      type: "boolean",
      required: true,
      source: { table: "profile", column: "tax_id_provided_to_other_employer" },
    });
    expect(TAX_ID_OTHER_EMPLOYER_QUESTION_V4).toBe(
      "Haben Sie Ihre Steueridentifikationsnummer bei einem anderen Arbeitgeber abgegeben und werden darüber abgerechnet?",
    );
    // Always asked: independent of whether a Steuer-ID was entered.
    expect(v4Field("bank.tax_id_other_employer").applies_when).toBeUndefined();
    expect(v4Field("bank.tax_id").required).toBe(false);
  });

  test("approved employment wording", () => {
    expect(HAS_SECONDARY_QUESTION_V4).toBe("Üben Sie aktuell eine Nebenbeschäftigung aus?");
    expect(v4Field("employment.has_secondary").label).toBe(HAS_SECONDARY_QUESTION_V4);
    expect(SHORT_TERM_DAYS_QUESTION_V4).toBe("Wie viele Tage waren Sie im Jahr {year} bereits kurzfristig beschäftigt?");
    expect(v4Field("employment.short_term_days").label).toBe(SHORT_TERM_DAYS_QUESTION_V4);
    const employment = FORM_CATALOG_2026_11_05_V4.sections.find((section) => section.id === "employment")!;
    expect(employment.groups!.find((group) => group.id === "secondary")!.heading).toBe("Aktuelle Nebenbeschäftigung");
  });

  test("v4 differs from v3 in exactly those four places (storage columns and rules are unchanged)", () => {
    const normalizeCatalog = (catalog: FormCatalog): FormCatalog => {
      const copy = structuredClone(catalog);
      const employment = copy.sections.find((section) => section.id === "employment")!;
      employment.groups!.find((group) => group.id === "secondary")!.heading = "<changed>";
      for (const section of copy.sections) {
        section.fields = section.fields.filter((field) => field.id !== "bank.tax_id_other_employer");
        for (const field of section.fields) {
          if (field.id === "employment.has_secondary" || field.id === "employment.short_term_days") field.label = "<changed>";
        }
      }
      return copy;
    };
    expect(normalizeCatalog(FORM_CATALOG_2026_11_05_V4)).toEqual(normalizeCatalog(FORM_CATALOG_2026_11_01_V3));
    expect(FORM_CATALOG_2026_11_05_V4.declarations).toEqual(FORM_CATALOG_2026_11_01_V3.declarations);
    expect(FORM_CATALOG_2026_11_05_V4.privacy_notice).toEqual(FORM_CATALOG_2026_11_01_V3.privacy_notice);
    // Same columns, same rules for every field that existed in v3.
    for (const field of v3Fields) {
      const next = v4Field(field.id);
      expect(next.source).toEqual(field.source);
      expect(next.applies_when).toEqual(field.applies_when);
      expect(next.type).toBe(field.type);
    }
  });
});

describe("catalog 2026-12-04-v5 (Standort Hamburg)", () => {
  const branchOptionsOf = (catalog: FormCatalog) =>
    allFields(catalog).find((field) => field.id === "personal.branch")!.options!;

  test("the current catalog offers exactly the branches the Personal Data step offers", () => {
    expect(branchOptionsOf(CURRENT_FORM_CATALOG)).toEqual(BRANCH_OPTIONS.map(({ value, label }) => ({ value, label })));
  });

  test("v5 is v4 plus the Hamburg option and nothing else", () => {
    const expected = structuredClone(FORM_CATALOG_2026_11_05_V4);
    branchOptionsOf(expected).push({ value: "Hamburg", label: "Hamburg" });
    expect(FORM_CATALOG_2026_12_04_V5).toEqual(expected);
  });

  test("no earlier released version was given the new option", () => {
    for (const entry of RELEASED_FORM_CATALOGS.filter((e) => e.version !== FORM_VERSION_2026_12_04_V5)) {
      expect(branchOptionsOf(entry.catalog).map((option) => option.value), entry.version).not.toContain("Hamburg");
    }
  });
});
