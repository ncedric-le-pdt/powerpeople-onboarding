import { describe, expect, test, vi } from "vitest";
import { buildZvooveInvitationEmail } from "@/lib/email/templates/zvoove-invitation";

// "server-only" throws unconditionally on import outside a Next.js
// server-bundle context — neutralized the same way
// tests/unit/email/document-reminder-template.test.ts already does.
vi.mock("server-only", () => ({}));

const URL = "https://bewerberbogen.power-people.eu/onboarding/recover/abc123";

describe("buildZvooveInvitationEmail", () => {
  test("subject matches the intended first-invitation wording", () => {
    const email = buildZvooveInvitationEmail({ invitationUrl: URL, expiresInDays: 3, firstName: null });
    expect(email.subject).toBe("Ihre Bewerbung bei Power People – nächste Schritte");
  });

  test("includes the invitation URL and the 3-day validity statement, in both html and text", () => {
    const email = buildZvooveInvitationEmail({ invitationUrl: URL, expiresInDays: 3, firstName: null });
    expect(email.html).toContain(URL);
    expect(email.html).toContain("3 Tage gültig");
    expect(email.text).toContain(URL);
    expect(email.text).toContain("3 Tage gültig");
  });

  test("uses the first name in the greeting when available", () => {
    const email = buildZvooveInvitationEmail({ invitationUrl: URL, expiresInDays: 3, firstName: "Jasin" });
    expect(email.html).toContain("Hallo Jasin,");
    expect(email.text).toContain("Hallo Jasin,");
  });

  test("falls back to a generic greeting when first name is absent — never throws", () => {
    const email = buildZvooveInvitationEmail({ invitationUrl: URL, expiresInDays: 3, firstName: null });
    expect(email.html).toContain("Guten Tag,");
    expect(email.text).toContain("Guten Tag,");
  });

  test("escapes an adversarial first name rather than injecting raw HTML", () => {
    const email = buildZvooveInvitationEmail({
      invitationUrl: URL,
      expiresInDays: 3,
      firstName: '<img src=x onerror="alert(1)">',
    });
    expect(email.html).not.toContain("<img src=x");
    expect(email.html).toContain("&lt;img");
  });

  test("never reveals Personalnummer, branch, or any internal/Zvoove identifier", () => {
    const email = buildZvooveInvitationEmail({ invitationUrl: URL, expiresInDays: 3, firstName: "Jasin" });
    expect(email.html).not.toMatch(/personalnummer/i);
    expect(email.html).not.toMatch(/zvoove/i);
    expect(email.html).not.toMatch(/branch|standort/i);
    expect(email.text).not.toMatch(/personalnummer/i);
    expect(email.text).not.toMatch(/zvoove/i);
  });

  test("renders a different day count correctly", () => {
    const email = buildZvooveInvitationEmail({ invitationUrl: URL, expiresInDays: 5, firstName: null });
    expect(email.html).toContain("5 Tage gültig");
    expect(email.text).toContain("5 Tage gültig");
  });
});
