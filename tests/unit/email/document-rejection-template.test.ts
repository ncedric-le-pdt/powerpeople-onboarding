import { describe, expect, test, vi } from "vitest";
import { buildDocumentRejectionEmail } from "@/lib/email/templates/document-rejection";

vi.mock("server-only", () => ({}));

const URL = "https://bewerberbogen.power-people.eu/onboarding/recover/abc123";

describe("buildDocumentRejectionEmail", () => {
  test("subject signals a document that must be replaced and names it", () => {
    const email = buildDocumentRejectionEmail({
      resumeUrl: URL,
      documentLabel: "Gesundheitszeugnis",
      rejectionReason: "Bild ist unscharf",
    });
    expect(email.subject).toBe("Bitte ersetzen Sie ein Dokument Ihrer Bewerbung bei Power People");
  });

  test("the applicant-facing document label appears in html and text", () => {
    const email = buildDocumentRejectionEmail({
      resumeUrl: URL,
      documentLabel: "Infektionsschutzbelehrung",
      rejectionReason: "Abgelaufen",
    });
    expect(email.html).toContain("Infektionsschutzbelehrung");
    expect(email.text).toContain("Infektionsschutzbelehrung");
  });

  test("the Office rejection reason appears in html and text", () => {
    const email = buildDocumentRejectionEmail({
      resumeUrl: URL,
      documentLabel: "Gesundheitszeugnis",
      rejectionReason: "Die Rückseite fehlt.\nBitte beide Seiten hochladen.",
    });
    expect(email.html).toContain("Die Rückseite fehlt.<br>Bitte beide Seiten hochladen.");
    expect(email.text).toContain("Die Rückseite fehlt.\nBitte beide Seiten hochladen.");
  });

  test("the reason is escaped in html (never interpreted as markup) but verbatim in text", () => {
    const reason = `<script>alert("x")</script> & 'quotes'`;
    const email = buildDocumentRejectionEmail({ resumeUrl: URL, documentLabel: "Gesundheitszeugnis", rejectionReason: reason });

    expect(email.html).not.toContain("<script>");
    expect(email.html).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;quotes&#39;");
    expect(email.text).toContain(reason);
  });

  test("contains the secure link as the call to action and an explanation that a replacement is required", () => {
    const email = buildDocumentRejectionEmail({ resumeUrl: URL, documentLabel: "Gesundheitszeugnis", rejectionReason: "x" });

    expect(email.html).toContain(`href="${URL}"`);
    expect(email.html).toContain("Dokument ersetzen");
    expect(email.text).toContain(URL);
    for (const body of [email.html, email.text]) {
      expect(body).toContain("korrigiertes Dokument");
    }
  });

  test("exposes no internal terminology", () => {
    const email = buildDocumentRejectionEmail({ resumeUrl: URL, documentLabel: "Gesundheitszeugnis", rejectionReason: "x" });
    for (const body of [email.subject, email.html, email.text]) {
      expect(body.toLowerCase()).not.toMatch(/zvoove|workflow|export|health_certificate|uuid/);
    }
  });
});
