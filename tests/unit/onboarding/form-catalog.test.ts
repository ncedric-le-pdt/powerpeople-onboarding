import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import {
  FORM_CATALOG_2026_10_26_V1,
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

// Pinned hashes of RELEASED catalog versions. A released version is immutable:
// if one of these fails, the catalog was edited — create a new version instead.
const PINNED_CATALOG_SHA256: Record<string, string> = {
  "2026-10-26-v1": "09236a43fa562780b45167b1a8a025d4894ad3c9d3c761676f7e4db9085dfdfe",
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
    expect(optionsOf("personal.branch").options).toEqual(plain(BRANCH_OPTIONS));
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

  for (const section of FORM_CATALOG_2026_10_26_V1.sections) {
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

  test("declarations: wording, heading and helper text appear in the Review form", () => {
    const source = normalize(read("components/onboarding/review-form.tsx"));
    for (const declaration of FORM_CATALOG_2026_10_26_V1.declarations) {
      for (const segment of declaration.wording_segments) {
        if ("t" in segment) {
          expect(source, declaration.id).toContain(normalize(segment.t));
        } else {
          expect(source, declaration.id).toContain(`>${segment.link}</LegalLink>`);
        }
      }
      if (declaration.group_heading) {
        expect(source).toContain(`>${declaration.group_heading}</h2>`);
      }
      if (declaration.group_help) {
        expect(source).toContain(declaration.group_help);
      }
    }
  });

  test("the authenticity declaration is shown only when a qualifying document exists", () => {
    const source = normalize(read("components/onboarding/review-form.tsx"));
    expect(source).toContain("{draft.hasQualifyingDocument && ( <DeclarationField id=\"documentAuthenticityConfirmed\"");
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
