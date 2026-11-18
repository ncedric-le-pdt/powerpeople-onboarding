import { describe, expect, test } from "vitest";
import {
  COMPLETION_GENERATOR_VERSION,
  CompletionIdentityUnavailableError,
  completionExportFilename,
  completionFilename,
  formatIsoDate,
  renderCompletionDocument,
  renderedIdentity,
  type CompletionSource,
} from "@/lib/belehrungen/completion/render";
import { extractPdfText } from "../../helpers/pdf-text";

const SOURCE: CompletionSource = {
  submissionId: "11111111-2222-4333-8444-555555555555",
  applicantId: "99999999-2222-4333-8444-555555555555",
  firstName: "Maria",
  lastName: "Mustermann",
  personalnummer: "100234",
  personalnummerSource: "external_payroll_employee_number",
  submittedAt: "2026-11-10T14:30:00.000Z",
  confirmationTextVersion: "2026-11-v1",
  confirmationText: "Ich habe die Belehrungen verstanden.\nIch bestätige das verbindlich.",
  stages: [
    { stage: "sicherheit", videoVersion: 2, questionSetVersion: 3, videoEndedAt: "2026-11-10T13:00:00.000Z", passedAt: "2026-11-10T13:10:00.000Z", renewalDueOn: "2027-11-10" },
    { stage: "folgebelehrung", videoVersion: 1, questionSetVersion: 1, videoEndedAt: "2026-11-10T14:00:00.000Z", passedAt: "2026-11-10T14:10:00.000Z", renewalDueOn: "2027-05-10" },
  ],
};

const squash = (text: string) => text.replace(/\s+/g, "");

describe("renderCompletionDocument", () => {
  test("prints employee, both trainings with dates, confirmation text and version", async () => {
    const bytes = await renderCompletionDocument(SOURCE);
    expect(Buffer.from(bytes).subarray(0, 5).toString()).toBe("%PDF-");
    const text = squash(await extractPdfText(bytes));
    for (const expected of [
      "MariaMustermann",
      "100234",
      "Sicherheitsbelehrung",
      "FolgebelehrungInfektionsschutz",
    ]) {
      expect(text).toContain(expected);
    }
    expect(text).toContain("10.11.2027");
    expect(text).toContain("10.05.2027");
    expect(text).toContain(squash("Ich habe die Belehrungen verstanden."));
    expect(text).toContain("2026-11-v1");
    expect(text).toContain(squash("10.11.2026 15:30"));
    expect(text).toContain(COMPLETION_GENERATOR_VERSION.replace(/\s/g, ""));
  });

  test("is deterministic", async () => {
    const [a, b] = [await renderCompletionDocument(SOURCE), await renderCompletionDocument(SOURCE)];
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true);
  }, 60_000);

  test("helpers", () => {
    expect(formatIsoDate("2027-05-10")).toBe("10.05.2027");
    expect(completionFilename("2026-11-10T23:30:00.000Z")).toBe("Belehrungsnachweis_2026-11-11.pdf");
  });

  test("the printed Personalnummer is exactly the identity that is recorded with the document", async () => {
    const padded: CompletionSource = { ...SOURCE, personalnummer: "  100234 ", personalnummerSource: "candidate_id" };
    const identity = renderedIdentity(padded);
    expect(identity).toEqual({ personalnummer: "100234", source: "candidate_id" });
    const text = squash(await extractPdfText(await renderCompletionDocument(padded)));
    // Label and value as visible text: the value that would be recorded is the value on the page.
    expect(text).toContain(squash(`Personalnummer ${identity!.personalnummer}`));
    expect(text).not.toContain("100234100234");
  }, 60_000);

  test.each([
    ["null", { personalnummer: null }],
    ["empty", { personalnummer: "" }],
    ["blank", { personalnummer: "   " }],
    ["no source", { personalnummerSource: null }],
    ["unknown source", { personalnummerSource: "guess" as never }],
  ])("a document without a usable identity is never rendered (%s)", async (_name, patch) => {
    const source: CompletionSource = { ...SOURCE, ...patch };
    expect(renderedIdentity(source)).toBeNull();
    await expect(renderCompletionDocument(source)).rejects.toBeInstanceOf(CompletionIdentityUnavailableError);
  });

  test("the export file name is deterministic, collision-resistant and free of personal data", () => {
    const shaA = "a".repeat(64);
    const shaB = "a".repeat(8) + "b".repeat(56);
    const shaC = "b" + "a".repeat(63);
    const day = "2026-11-10T14:30:00.000Z";
    expect(completionExportFilename(day, shaA)).toBe("Belehrungsnachweis_2026-11-10_aaaaaaaa.pdf");
    expect(completionExportFilename(day, shaA)).toBe(completionExportFilename(day, shaA));
    // Same Berlin day, different content: different names.
    expect(completionExportFilename(day, shaA)).not.toBe(completionExportFilename(day, shaC));
    // Berlin day boundary follows the existing download name.
    expect(completionExportFilename("2026-11-10T23:30:00.000Z", shaA)).toBe("Belehrungsnachweis_2026-11-11_aaaaaaaa.pdf");
    // The name is only a label: it never replaces the full SHA-256 as key (a shared prefix collides by design).
    expect(completionExportFilename(day, shaA)).toBe(completionExportFilename(day, shaB));
    expect(completionExportFilename(day, shaA)).not.toMatch(/Mustermann|Maria|100234/);
    expect(() => completionExportFilename(day, "xyz")).toThrow();
    expect(() => completionExportFilename(day, "A".repeat(64))).toThrow();
  });

  test("the Office / Lohn download name is unchanged", () => {
    expect(completionFilename("2026-11-10T14:30:00.000Z")).toBe("Belehrungsnachweis_2026-11-10.pdf");
  });
});
