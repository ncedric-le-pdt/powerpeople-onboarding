import { describe, expect, test, vi } from "vitest";
import { buildDocumentReminderEmail, buildInfectionProtectionReminderEmail } from "@/lib/email/templates/document-reminder";
import { buildOfficeMissingDocumentsRequestEmail } from "@/lib/email/templates/office-missing-documents-request";

// "server-only" throws unconditionally on import outside a Next.js
// server-bundle context — neutralized the same way
// tests/unit/office/applicant-detail-service.test.ts already does, for
// the same reason (these template modules are otherwise plain, pure
// functions with nothing else to mock). vi.mock calls are hoisted above
// the imports above by Vitest's own transform, so this still runs
// before either template module is evaluated despite appearing after
// them textually.
vi.mock("server-only", () => ({}));

const RESUME_URL = "https://bewerberbogen.power-people.eu/onboarding/recover/abc123";

describe("buildDocumentReminderEmail", () => {
  test("subject matches the ticket's exact example", () => {
    const email = buildDocumentReminderEmail({
      resumeUrl: RESUME_URL,
      missingDocumentLabels: ["Aufenthaltstitel"],
    });
    expect(email.subject).toBe("Erinnerung: Vervollständigung Ihrer Bewerbungsunterlagen");
  });

  // P1-B: the automatic reminder now also reaches applicants who already
  // submitted (Nachreichung) — it must never tell them to ignore it just
  // because the form itself is finished.
  test("wording fits both an unfinished and an already submitted Bewerberbogen", () => {
    const email = buildDocumentReminderEmail({
      resumeUrl: RESUME_URL,
      missingDocumentLabels: ["Infektionsschutzbelehrung"],
    });

    for (const body of [email.html, email.text]) {
      expect(body).toContain("Dokumente hochladen");
      expect(body).toContain("Falls Sie diese Dokumente inzwischen bereits hochgeladen haben");
      expect(body).not.toContain("bereits vervollständigt");
      expect(body).not.toContain("Onboarding fortsetzen");
    }
  });

  test("lists every missing document and includes the resume link, in both html and text", () => {
    const email = buildDocumentReminderEmail({
      resumeUrl: RESUME_URL,
      missingDocumentLabels: ["Aufenthaltstitel", "Infektionsschutzbelehrung"],
    });

    expect(email.html).toContain("Aufenthaltstitel");
    expect(email.html).toContain("Infektionsschutzbelehrung");
    expect(email.html).toContain(RESUME_URL);
    expect(email.text).toContain("Aufenthaltstitel");
    expect(email.text).toContain("Infektionsschutzbelehrung");
    expect(email.text).toContain(RESUME_URL);
  });

  test("a single missing document still renders correctly", () => {
    const email = buildDocumentReminderEmail({
      resumeUrl: RESUME_URL,
      missingDocumentLabels: ["Aufenthaltstitel"],
    });
    expect(email.html).toContain("Aufenthaltstitel");
    expect(email.text).toContain("- Aufenthaltstitel");
  });

  test("escapes an adversarial document label rather than injecting raw HTML", () => {
    const email = buildDocumentReminderEmail({
      resumeUrl: RESUME_URL,
      missingDocumentLabels: ['<img src=x onerror="alert(1)">'],
    });
    expect(email.html).not.toContain("<img src=x");
    expect(email.html).toContain("&lt;img");
  });

  test("never reveals an applicant id, email, or internal identifier — only the resume URL and labels it was given", () => {
    const email = buildDocumentReminderEmail({
      resumeUrl: RESUME_URL,
      missingDocumentLabels: ["Aufenthaltstitel"],
    });
    expect(email.html).not.toMatch(/applicant/i);
    expect(email.text).not.toMatch(/applicant/i);
  });
});

describe("buildOfficeMissingDocumentsRequestEmail", () => {
  test("subject matches the ticket's exact example", () => {
    const email = buildOfficeMissingDocumentsRequestEmail({
      resumeUrl: RESUME_URL,
      missingDocumentLabels: ["Aufenthaltstitel"],
    });
    expect(email.subject).toBe("Ihre fehlenden Unterlagen bei Power People");
  });

  test("lists every missing document and includes the resume link", () => {
    const email = buildOfficeMissingDocumentsRequestEmail({
      resumeUrl: RESUME_URL,
      missingDocumentLabels: ["Arbeitserlaubnis", "Aufenthaltstitel"],
    });

    expect(email.html).toContain("Arbeitserlaubnis");
    expect(email.html).toContain("Aufenthaltstitel");
    expect(email.html).toContain(RESUME_URL);
    expect(email.text).toContain("Arbeitserlaubnis");
    expect(email.text).toContain("Aufenthaltstitel");
    expect(email.text).toContain(RESUME_URL);
  });

  test("wording is distinct from the automatic reminder — reads as an office-reviewed request, not a generic nudge", () => {
    const officeEmail = buildOfficeMissingDocumentsRequestEmail({
      resumeUrl: RESUME_URL,
      missingDocumentLabels: ["Aufenthaltstitel"],
    });
    expect(officeEmail.html).toMatch(/geprüft/i);
    expect(officeEmail.subject).not.toBe("Erinnerung zu Ihrem Bewerberbogen");
  });
});

describe("buildInfectionProtectionReminderEmail (Reminder 2)", () => {
  test("is a distinct final reminder about the Infektionsschutz document only", () => {
    const email = buildInfectionProtectionReminderEmail({
      resumeUrl: RESUME_URL,
      missingDocumentLabels: ["Infektionsschutzbelehrung"],
    });
    expect(email.subject).toBe("Letzte Erinnerung: Ihre Infektionsschutzbelehrung bei Power People");
    expect(email.subject).not.toBe("Erinnerung zu Ihrem Bewerberbogen");
    expect(email.text).toContain("letzte Erinnerung");
    expect(email.text).toContain("- Infektionsschutzbelehrung");
    expect(email.text).not.toContain("Aufenthaltstitel");
    expect(email.html).toContain(RESUME_URL);
    expect(email.text).toContain(RESUME_URL);
  });

  test("escapes the label", () => {
    const email = buildInfectionProtectionReminderEmail({ resumeUrl: RESUME_URL, missingDocumentLabels: ["<b>x</b>"] });
    expect(email.html).not.toContain("<b>x</b>");
  });
});
