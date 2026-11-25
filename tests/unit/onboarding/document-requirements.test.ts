import { describe, expect, test } from "vitest";
import {
  DOCUMENT_REQUIREMENT_DEFINITIONS,
  DOCUMENT_TYPE,
  INFECTION_PROTECTION_INSTRUCTION_URL,
  OBSOLETE_DOCUMENT_TYPE,
  OBSOLETE_DOCUMENT_TYPES,
  certificateDocumentTypeForStatus,
  deriveApplicableDocumentRequirements,
  isActiveDocumentType,
  outstandingDocumentRequirements,
  showsSkipUploadChoice,
  type DocumentRequirementProfile,
} from "@/lib/onboarding/document-requirements";

const ACTIVE_TYPES = [
  "school_certificate",
  "university_enrollment_certificate",
  "residence_permit",
  "work_permit",
  "infection_protection_instruction",
];

const OBSOLETE_TYPES = [
  "apprenticeship_document",
  "curriculum_vitae",
  "driver_license",
  "certificates",
  "other_document",
  "identity_document",
];

function profile(overrides: Partial<DocumentRequirementProfile>): DocumentRequirementProfile {
  return {
    currentStatus: null,
    isEuCitizen: null,
    ...overrides,
  };
}

describe("active document types", () => {
  test("DOCUMENT_REQUIREMENT_DEFINITIONS contains exactly the five active types", () => {
    const types = DOCUMENT_REQUIREMENT_DEFINITIONS.map((d) => d.documentType).sort();
    expect(types).toEqual([...ACTIVE_TYPES].sort());
  });

  test("definitions have unique document types", () => {
    const types = DOCUMENT_REQUIREMENT_DEFINITIONS.map((d) => d.documentType);
    expect(new Set(types).size).toBe(types.length);
  });

  test.each(ACTIVE_TYPES)("isActiveDocumentType(%s) is true", (type) => {
    expect(isActiveDocumentType(type)).toBe(true);
  });
});

describe("obsolete document types", () => {
  test("OBSOLETE_DOCUMENT_TYPES contains exactly six unique entries (Ticket 5.11.8's five + identity_document)", () => {
    expect(OBSOLETE_DOCUMENT_TYPES.size).toBe(6);
    expect(Array.from(OBSOLETE_DOCUMENT_TYPES).sort()).toEqual([...OBSOLETE_TYPES].sort());
  });

  test.each(OBSOLETE_TYPES)("isActiveDocumentType(%s) is false", (type) => {
    expect(isActiveDocumentType(type)).toBe(false);
  });

  test("no obsolete type exists in the active definitions", () => {
    const activeTypes = new Set(DOCUMENT_REQUIREMENT_DEFINITIONS.map((d) => d.documentType));
    for (const obsolete of Object.values(OBSOLETE_DOCUMENT_TYPE)) {
      expect(activeTypes.has(obsolete)).toBe(false);
    }
  });
});

describe("Ticket P1 — identity_document is retired", () => {
  test("is retired, never applicable, and has no catalog definition or label", () => {
    expect(isActiveDocumentType("identity_document")).toBe(false);
    for (const isEuCitizen of [true, false, null]) {
      const applicable = deriveApplicableDocumentRequirements(profile({ isEuCitizen }));
      expect(applicable.map((d) => d.documentType)).not.toContain("identity_document");
    }
    expect(DOCUMENT_REQUIREMENT_DEFINITIONS.some((d) => d.documentType === "identity_document")).toBe(false);
    expect(DOCUMENT_REQUIREMENT_DEFINITIONS.some((d) => /Ausweis|Reisepass/.test(`${d.label} ${d.description}`))).toBe(false);
  });
});

describe("isActiveDocumentType — unrecognized value", () => {
  // isActiveDocumentType is literally `!OBSOLETE_DOCUMENT_TYPES.has(x)` —
  // an unrecognized value is not in the obsolete set, so it evaluates to
  // true ("not obsolete"), not false. This is the actual, current
  // production semantics; the ticket's "unknown values return false if
  // supported" is not supported by this implementation, so that case is
  // not asserted as false here — see the final report.
  test("a value that is neither active nor obsolete is treated as not-obsolete (true)", () => {
    expect(isActiveDocumentType("totally-made-up-type")).toBe(true);
  });
});

describe("applicability — EU applicant", () => {
  test("only infection_protection_instruction applies without a certificate status", () => {
    const applicable = deriveApplicableDocumentRequirements(profile({ isEuCitizen: true }));
    expect(applicable.map((d) => d.documentType)).toEqual([DOCUMENT_TYPE.INFECTION_PROTECTION_INSTRUCTION]);
  });

  test("residence_permit does not apply", () => {
    const applicable = deriveApplicableDocumentRequirements(profile({ isEuCitizen: true }));
    expect(applicable.map((d) => d.documentType)).not.toContain(DOCUMENT_TYPE.RESIDENCE_PERMIT);
  });

  test("work_permit does not apply", () => {
    const applicable = deriveApplicableDocumentRequirements(profile({ isEuCitizen: true }));
    expect(applicable.map((d) => d.documentType)).not.toContain(DOCUMENT_TYPE.WORK_PERMIT);
  });
});

describe("applicability — non-EU applicant", () => {
  // UX refinement ticket: residence_permit/work_permit no longer depend
  // on a prior yes/no answer — every non-EU applicant sees both,
  // unconditionally, non-blocking (is_required=false).
  test("residence_permit applies unconditionally for a non-EU applicant", () => {
    const applicable = deriveApplicableDocumentRequirements(profile({ isEuCitizen: false }));
    expect(applicable.map((d) => d.documentType)).toContain(DOCUMENT_TYPE.RESIDENCE_PERMIT);
  });

  test("work_permit applies unconditionally for a non-EU applicant", () => {
    const applicable = deriveApplicableDocumentRequirements(profile({ isEuCitizen: false }));
    expect(applicable.map((d) => d.documentType)).toContain(DOCUMENT_TYPE.WORK_PERMIT);
  });

  test("both permit documents are isRequired=false (non-blocking)", () => {
    const residencePermit = DOCUMENT_REQUIREMENT_DEFINITIONS.find(
      (d) => d.documentType === DOCUMENT_TYPE.RESIDENCE_PERMIT,
    );
    const workPermit = DOCUMENT_REQUIREMENT_DEFINITIONS.find(
      (d) => d.documentType === DOCUMENT_TYPE.WORK_PERMIT,
    );
    expect(residencePermit?.isRequired).toBe(false);
    expect(workPermit?.isRequired).toBe(false);
  });
});

describe("applicability — null EU status", () => {
  test("residence_permit and work_permit do not apply", () => {
    const applicable = deriveApplicableDocumentRequirements(profile({ isEuCitizen: null }));
    const types = applicable.map((d) => d.documentType);
    expect(types).not.toContain(DOCUMENT_TYPE.RESIDENCE_PERMIT);
    expect(types).not.toContain(DOCUMENT_TYPE.WORK_PERMIT);
  });
});

describe("applicability — employment status certificates", () => {
  test("school_certificate applies only for school_student", () => {
    const school = deriveApplicableDocumentRequirements(profile({ currentStatus: "school_student" }));
    const university = deriveApplicableDocumentRequirements(
      profile({ currentStatus: "university_student" }),
    );
    const unrelated = deriveApplicableDocumentRequirements(profile({ currentStatus: "employed" }));
    expect(school.map((d) => d.documentType)).toContain(DOCUMENT_TYPE.SCHOOL_CERTIFICATE);
    expect(university.map((d) => d.documentType)).not.toContain(DOCUMENT_TYPE.SCHOOL_CERTIFICATE);
    expect(unrelated.map((d) => d.documentType)).not.toContain(DOCUMENT_TYPE.SCHOOL_CERTIFICATE);
  });

  test("university_enrollment_certificate applies only for university_student", () => {
    const university = deriveApplicableDocumentRequirements(
      profile({ currentStatus: "university_student" }),
    );
    const school = deriveApplicableDocumentRequirements(profile({ currentStatus: "school_student" }));
    expect(university.map((d) => d.documentType)).toContain(
      DOCUMENT_TYPE.UNIVERSITY_ENROLLMENT_CERTIFICATE,
    );
    expect(school.map((d) => d.documentType)).not.toContain(
      DOCUMENT_TYPE.UNIVERSITY_ENROLLMENT_CERTIFICATE,
    );
  });

  test("both certificates remain isRequired=false (optional)", () => {
    const school = DOCUMENT_REQUIREMENT_DEFINITIONS.find(
      (d) => d.documentType === DOCUMENT_TYPE.SCHOOL_CERTIFICATE,
    );
    const university = DOCUMENT_REQUIREMENT_DEFINITIONS.find(
      (d) => d.documentType === DOCUMENT_TYPE.UNIVERSITY_ENROLLMENT_CERTIFICATE,
    );
    expect(school?.isRequired).toBe(false);
    expect(university?.isRequired).toBe(false);
  });

  test("apprenticeship_document never appears in active definitions", () => {
    const apprentice = deriveApplicableDocumentRequirements(profile({ currentStatus: "apprentice" }));
    expect(apprentice.map((d) => d.documentType)).not.toContain(
      OBSOLETE_DOCUMENT_TYPE.APPRENTICESHIP_DOCUMENT,
    );
    expect(
      DOCUMENT_REQUIREMENT_DEFINITIONS.some(
        (d) => d.documentType === OBSOLETE_DOCUMENT_TYPE.APPRENTICESHIP_DOCUMENT,
      ),
    ).toBe(false);
  });
});

describe("applicability — always-applicable", () => {
  test("infection_protection_instruction applies regardless of profile", () => {
    const emptyProfile = deriveApplicableDocumentRequirements(profile({}));
    const fullProfile = deriveApplicableDocumentRequirements(
      profile({ currentStatus: "employed", isEuCitizen: false }),
    );
    expect(emptyProfile.map((d) => d.documentType)).toContain(
      DOCUMENT_TYPE.INFECTION_PROTECTION_INSTRUCTION,
    );
    expect(fullProfile.map((d) => d.documentType)).toContain(
      DOCUMENT_TYPE.INFECTION_PROTECTION_INSTRUCTION,
    );
  });
});

describe("certificateDocumentTypeForStatus", () => {
  test("school_student maps to school_certificate", () => {
    expect(certificateDocumentTypeForStatus("school_student")).toBe(
      DOCUMENT_TYPE.SCHOOL_CERTIFICATE,
    );
  });

  test("university_student maps to university_enrollment_certificate", () => {
    expect(certificateDocumentTypeForStatus("university_student")).toBe(
      DOCUMENT_TYPE.UNIVERSITY_ENROLLMENT_CERTIFICATE,
    );
  });

  test.each(["employed", "job_seeking", "apprentice", "other", null])(
    "%s maps to null",
    (status) => {
      expect(certificateDocumentTypeForStatus(status)).toBeNull();
    },
  );
});

describe("maxFiles values", () => {
  test.each([
    [DOCUMENT_TYPE.RESIDENCE_PERMIT, 2],
    [DOCUMENT_TYPE.WORK_PERMIT, 2],
    [DOCUMENT_TYPE.SCHOOL_CERTIFICATE, 1],
    [DOCUMENT_TYPE.UNIVERSITY_ENROLLMENT_CERTIFICATE, 1],
    [DOCUMENT_TYPE.INFECTION_PROTECTION_INSTRUCTION, 1],
  ])("%s has maxFiles=%i", (type, expected) => {
    const definition = DOCUMENT_REQUIREMENT_DEFINITIONS.find((d) => d.documentType === type);
    expect(definition?.maxFiles).toBe(expected);
  });
});

// Mannheim pilot ticket: the confirmed external Infektionsschutzbelehrung
// provider link, and the widened skip-choice-gate condition that now
// also covers infection_protection_instruction despite its is_required
// staying true.
describe("INFECTION_PROTECTION_INSTRUCTION_URL", () => {
  test("is the confirmed external provider URL", () => {
    expect(INFECTION_PROTECTION_INSTRUCTION_URL).toBe("https://www.dein-gesundheitszeugnis.de/products/infektionsschutz-erstbelehrung");
  });
});

describe("showsSkipUploadChoice", () => {
  test("is true for infection_protection_instruction even though isRequired is true", () => {
    expect(
      showsSkipUploadChoice({
        documentType: DOCUMENT_TYPE.INFECTION_PROTECTION_INSTRUCTION,
        isRequired: true,
      }),
    ).toBe(true);
  });

  test("is true for any isRequired=false document type (unchanged behavior)", () => {
    expect(
      showsSkipUploadChoice({ documentType: DOCUMENT_TYPE.SCHOOL_CERTIFICATE, isRequired: false }),
    ).toBe(true);
  });

  test("is false for a required document type other than infection_protection_instruction", () => {
    expect(
      showsSkipUploadChoice({ documentType: "some_required_type", isRequired: true }),
    ).toBe(false);
  });
});

// Flag: DOCUMENT_REQUIREMENT_DEFINITIONS/deriveApplicableDocumentRequirements
// is a hand-maintained TypeScript mirror of the SQL catalog in
// seed_applicant_document_requirements/get_document_completion (see this
// file's own header comment). These tests protect the TS mirror only —
// they cannot and do not verify the live database's applicability rules,
// which remain the runtime source of truth. RPC-level coverage of the SQL
// catalog belongs to Ticket 5.12.3.

describe("outstandingDocumentRequirements (P1-B)", () => {
  const infection = { id: "r-ipi", documentType: "infection_protection_instruction", isRequired: true };
  const permit = { id: "r-permit", documentType: "residence_permit", isRequired: false };
  const genericOptional = { id: "r-opt", documentType: "future_optional_document", isRequired: false };

  test("a required or visually required requirement without any document is outstanding", () => {
    expect(outstandingDocumentRequirements([infection, permit], [])).toEqual([infection, permit]);
  });

  test("a genuinely optional (not visually required) requirement is never outstanding", () => {
    expect(outstandingDocumentRequirements([genericOptional], [])).toEqual([]);
  });

  test.each(["uploaded", "verified"])("a '%s' document satisfies its requirement", (status) => {
    expect(outstandingDocumentRequirements([infection], [{ requirementId: "r-ipi", status }])).toEqual([]);
  });

  test.each(["rejected", "pending_upload", "superseded"])(
    "a requirement whose only document is '%s' is still outstanding",
    (status) => {
      expect(outstandingDocumentRequirements([infection], [{ requirementId: "r-ipi", status }])).toEqual([infection]);
    },
  );

  test("a document only satisfies its own requirement", () => {
    expect(
      outstandingDocumentRequirements([infection, permit], [{ requirementId: "r-permit", status: "uploaded" }]),
    ).toEqual([infection]);
  });
});
