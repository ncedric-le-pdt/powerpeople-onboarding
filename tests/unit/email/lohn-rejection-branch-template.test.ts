import { describe, expect, test, vi } from "vitest";
import { buildLohnRejectionBranchEmail } from "@/lib/email/templates/lohn-rejection-branch";
import { resolveBranchNotificationRecipient } from "@/lib/config/branch-notification-recipients";
import { BRANCH_VALUES } from "@/lib/data/branches";
import { formatGermanDateTime } from "@/lib/office/applicant-labels";

vi.mock("server-only", () => ({}));

const INPUT = {
  applicantName: "Erika Mustermann",
  branch: "Mannheim",
  documentLabel: "Aufenthaltstitel – Rückseite",
  rejectionReason: "Die Rückseite ist <b>nicht</b> lesbar.\nBitte neu.",
  lohnStaffName: "Lena Lohn",
  rejectedAt: "26.11.2026, 14:32",
  officeUrl: "https://bewerberbogen.power-people.eu/office/applicants/11111111-1111-1111-1111-111111111111",
};

describe("Lohn rejection branch email", () => {
  test("German subject with the applicant's name and every required fact in both parts", () => {
    const { subject, html, text } = buildLohnRejectionBranchEmail(INPUT);
    expect(subject).toBe("Dokument abgelehnt – Erika Mustermann");
    for (const value of [
      "Bewerber:in: Erika Mustermann",
      "Niederlassung: Mannheim",
      "Dokument: Aufenthaltstitel – Rückseite",
      "Abgelehnt von: Lena Lohn (Lohn)",
      "Zeitpunkt: 26.11.2026, 14:32 Uhr",
      "veranlassen Sie die erforderlichen Schritte",
    ]) {
      expect(text).toContain(value);
      expect(html).toContain(value);
    }
    expect(text).toContain(INPUT.rejectionReason);
    expect(text).toContain(INPUT.officeUrl);
  });

  test("the reason is escaped, never interpreted as markup, and keeps its line breaks", () => {
    const { html } = buildLohnRejectionBranchEmail(INPUT);
    expect(html).toContain("&lt;b&gt;nicht&lt;/b&gt; lesbar.<br>Bitte neu.");
    expect(html).not.toContain("<b>nicht</b>");
  });

  test("line breaks and control characters in names cannot reach the subject", () => {
    const { subject } = buildLohnRejectionBranchEmail({ ...INPUT, applicantName: "Erika\r\nBcc: x@example.invalid\u0000" });
    expect(subject).toBe("Dokument abgelehnt – Erika Bcc: x@example.invalid");
  });

  test("an unknown Lohn staff name omits the line", () => {
    const { text, html } = buildLohnRejectionBranchEmail({ ...INPUT, lohnStaffName: null });
    expect(text).not.toContain("Abgelehnt von");
    expect(html).not.toContain("Abgelehnt von");
  });

  test("the only link is the Office detail page: no token, query or attachment", () => {
    const { html } = buildLohnRejectionBranchEmail(INPUT);
    const links = Array.from(html.matchAll(/href="([^"]+)"/g), (m) => m[1]);
    expect(new Set(links)).toEqual(new Set([INPUT.officeUrl]));
    expect(html).not.toMatch(/token|recover|IBAN/i);
  });

  test("the rejection time is shown in Europe/Berlin, in summer and winter time", () => {
    expect(formatGermanDateTime("2026-07-01T12:00:00Z")).toBe("01.07.2026, 14:00");
    expect(formatGermanDateTime("2026-12-31T23:30:00Z")).toBe("01.01.2027, 00:30");
  });
});

describe("branch recipients", () => {
  test("each of the six branches has exactly its own mailbox", () => {
    expect(Object.fromEntries(BRANCH_VALUES.map((b) => [b, resolveBranchNotificationRecipient(b)]))).toEqual({
      Mannheim: "mannheim@power-people.eu",
      Berlin: "berlin@power-people.eu",
      Hannover: "hannover@power-people.eu",
      Stuttgart: "stuttgart@power-people.eu",
      Frankfurt: "frankfurt@power-people.eu",
      Hamburg: "hamburg@power-people.eu",
    });
  });

  test.each(["Bremen", "mannheim", "", "toString", "__proto__"])("%j has no recipient and no fallback", (branch) => {
    expect(resolveBranchNotificationRecipient(branch)).toBeNull();
  });
});
