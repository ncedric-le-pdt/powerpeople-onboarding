import { describe, expect, test } from "vitest";
import {
  COMPLETION_GENERATOR_VERSION,
  completionFilename,
  formatIsoDate,
  renderCompletionDocument,
  type CompletionSource,
} from "@/lib/belehrungen/completion/render";
import { extractPdfText } from "../../helpers/pdf-text";

const SOURCE: CompletionSource = {
  submissionId: "11111111-2222-4333-8444-555555555555",
  applicantId: "99999999-2222-4333-8444-555555555555",
  firstName: "Maria",
  lastName: "Mustermann",
  personalnummer: "100234",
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
});
