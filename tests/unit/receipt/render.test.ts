import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { PDFDocument, PDFName, PDFRawStream } from "pdf-lib";
import { RECEIPT_GENERATOR_VERSION, renderSubmissionReceipt } from "@/lib/receipt/render";
import { SnapshotIntegrityError, parseStoredSnapshot } from "@/lib/receipt/snapshot";
import { extractPdfPages, extractPdfText } from "../../helpers/pdf-text";
import {
  FIXTURE_SUBMISSION_ID,
  buildSnapshotFixture,
  toStoredEvidence,
  type SnapshotFixtureOptions,
} from "../../helpers/receipt-snapshot-fixture";

async function render(options: SnapshotFixtureOptions = {}) {
  const stored = toStoredEvidence(buildSnapshotFixture(options));
  const bytes = await renderSubmissionReceipt(parseStoredSnapshot(stored), {
    submissionId: stored.submissionId,
    snapshotSha256: stored.snapshotSha256,
  });
  return { bytes, stored };
}

const squash = (text: string) => text.replace(/\s+/g, "");

const FULL_VALUES = {
  "personal.first_name": "Maria",
  "personal.last_name": "Mustermann",
  "registration.email": "maria.mustermann@example.com",
  "bank.account_holder": "Maria Mustermann",
  "bank.iban": "DE89370400440532013000",
  "bank.tax_id": "86095742719",
  "bank.social_security_number": "65170839J003",
  "bank.lookup_status": "identified",
  "bank.bank_code": "37040044",
  "bank.bank_name": "Commerzbank Köln",
  "bank.bic": "COBADEFFXXX",
};

describe("renderSubmissionReceipt", () => {
  test("prints the full submitted values, unmasked", async () => {
    const { bytes } = await render({ values: FULL_VALUES });
    const text = squash(await extractPdfText(bytes));
    for (const value of [
      "DE89370400440532013000",
      "86095742719",
      "65170839J003",
      "COBADEFFXXX",
      "CommerzbankKöln",
      "37040044",
      "maria.mustermann@example.com",
      "MariaMustermann",
    ]) {
      expect(text).toContain(value);
    }
    // The bank facts are labelled as automatically determined, not as an applicant entry.
    expect(text).toContain(squash("Automatisch ermittelt"));
  });

  test("is a multi-page German document with correct page numbering", async () => {
    const { bytes } = await render({ values: FULL_VALUES });
    const pages = await extractPdfPages(bytes);
    expect(pages.length).toBeGreaterThan(1);
    pages.forEach((page, index) => {
      expect(squash(page)).toContain(squash(`Seite ${index + 1} von ${pages.length}`));
    });
    expect(pages[0]).toContain("Einreichungsnachweis");
    const doc = await PDFDocument.load(bytes);
    expect(doc.getTitle()).toBe("Einreichungsnachweis");
  });

  test("covers every questionnaire section, document evidence, declarations and technical evidence", async () => {
    const { bytes } = await render({ values: FULL_VALUES });
    const text = squash(await extractPdfText(bytes));
    for (const heading of [
      "Vorgang",
      "Persönliche Angaben",
      "Adresse und Kontakt",
      "Bank- und Steuerangaben",
      "Weitere Angaben",
      "Hochgeladene Dokumente",
      "Erklärungen und Bestätigungen",
      "Technische Nachweise",
      "Integrität",
    ]) {
      expect(text).toContain(squash(heading));
    }
    expect(text).toContain(squash("aufenthaltstitel-vorderseite.pdf"));
    expect(text).toContain(squash("Aufenthaltstitel (Vorderseite)"));
    expect(text).toContain(squash("Arbeitserlaubnis"));
  });

  test("renders long values - with and without break opportunities - completely across pages", async () => {
    const spaced = Array.from({ length: 400 }, (_, i) => `wort${i}`).join(" ");
    const unbroken = "X".repeat(900);
    const { bytes } = await render({
      values: { "address.addition": spaced, "address.street": unbroken },
    });
    const text = squash(await extractPdfText(bytes, { bodyOnly: true }));
    expect(text).toContain(squash(spaced));
    expect(text).toContain(unbroken);
  });

  test("a row longer than a page flows over page breaks without losing text", async () => {
    const huge = Array.from({ length: 2500 }, (_, i) => `satz${i}`).join(" ");
    const { bytes } = await render({ values: { "address.addition": huge } });
    const pages = await extractPdfPages(bytes, { bodyOnly: true });
    expect(pages.length).toBeGreaterThan(3);
    expect(squash(pages.join(""))).toContain(squash(huge));
  });

  test("supports Unicode names beyond Latin-1", async () => {
    const { bytes } = await render({
      values: { "personal.first_name": "Zoë-Łukasz", "personal.last_name": "Şahin Ñuñez-Çelik Đorđević" },
    });
    const text = squash(await extractPdfText(bytes));
    expect(text).toContain("Zoë-Łukasz");
    expect(text).toContain(squash("Şahin Ñuñez-Çelik Đorđević"));
    expect(text).not.toContain(squash("nicht dargestellt werden"));
  });

  test("replaces characters the font cannot draw and says so", async () => {
    const { bytes } = await render({ values: { "personal.first_name": "Li 李" } });
    const text = await extractPdfText(bytes);
    expect(text).toContain("Li ?");
    expect(squash(text)).toContain(squash("Einzelne Zeichen konnten in diesem Dokument nicht dargestellt werden"));
  });

  test("shows absent and inapplicable values explicitly and never invents one", async () => {
    const { bytes } = await render({
      values: { "bank.tax_id": null, "bank.social_security_number": null, "employment.had_agency": false },
    });
    const text = squash(await extractPdfText(bytes));
    expect(text).toContain(squash("Keine Angabe"));
    expect(text).toContain(squash("Nicht anwendbar (Frage wurde nicht gestellt)"));
  });

  test("conditional sections: dependent questions of an inapplicable question are not applicable", async () => {
    const { stored } = await render({ values: { "employment.had_agency": false } });
    const snapshot = JSON.parse(stored.snapshotCanonical);
    const fields = snapshot.sections.flatMap((section: { fields: { id: string; status: string }[] }) => section.fields);
    expect(fields.find((f: { id: string }) => f.id === "employment.agency_client").status).toBe("not_applicable");
    const { bytes } = await render({ values: { "employment.had_agency": false } });
    expect(await extractPdfText(bytes)).toContain("Kunde / Einsatzbetrieb");
  });

  test("prints the three declarations with wording and recorded confirmation", async () => {
    const { bytes } = await render();
    const text = squash(await extractPdfText(bytes));
    expect(text).toContain(squash("Ausdrücklich bestätigt"));
    expect(text).toContain(squash("14.10.2026 10:30:15 MESZ"));
    expect(text).toContain(squash("Datenschutzhinweis"));
    const snapshot = JSON.parse((await render()).stored.snapshotCanonical);
    expect(snapshot.declarations).toHaveLength(3);
    for (const declaration of snapshot.declarations) {
      expect(text).toContain(squash(declaration.wording_plain.slice(0, 40)));
    }
  });

  test("a declaration that was not presented is shown as not presented, not as confirmed", async () => {
    const { bytes } = await render({ hasDocuments: false });
    const text = squash(await extractPdfText(bytes));
    expect(text).toContain(squash("Nicht vorgelegt"));
    expect(text).toContain(squash("Zum Zeitpunkt der Einreichung war kein Dokument hochgeladen."));
  });

  test("labels inferred access evidence 'abgeleitet' and recorded evidence as recorded", async () => {
    const inferred = squash(await extractPdfText((await render()).bytes));
    expect(inferred).toContain(squash("abgeleitet (aus der Art der Anlage des Vorgangs)"));
    expect(inferred).toContain(squash("abgeleitet (kein Verweis auf einen versendeten Link gefunden)"));
    expect(inferred).toContain(squash("Identitätsprüfung"));

    const recorded = squash(
      await extractPdfText(
        (
          await render({
            access: {
              origin: { status: "recorded", method: "zvoove_import", basis: "inferred_shape", at: "2026-10-01T08:00:00.000000Z" },
              first_session: { status: "recorded", method: "invitation_link", basis: "recorded_reference", at: "2026-10-02T08:00:00.000000Z" },
              submission_session: { status: "not_recorded" },
              sessions_established: 1,
            },
          })
        ).bytes,
      ),
    );
    expect(recorded).toContain(squash("Einladungslink"));
    expect(recorded).toContain(squash("aufgezeichnet (Verweis auf einen versendeten Link)"));
    expect(recorded).toContain(squash("Nicht erfasst"));
    expect(recorded).toContain(squash("Nicht erhoben"));
  });

  test("never presents inferred access as verified identity evidence", async () => {
    const text = squash(await extractPdfText((await render()).bytes));
    expect(text).toContain(squash("Sie belegen keine Identität."));
    expect(text).not.toMatch(/Identitätnachgewiesen|Identitätverifiziert/);
  });

  test("legacy_unconfirmed evidence is labelled as such, never as a confirmed submission", async () => {
    const legacy = squash(await extractPdfText((await render({ evidenceLevel: "legacy_unconfirmed" })).bytes));
    expect(legacy).toContain(squash("Altbestand – nicht bestätigt"));
    expect(legacy).toContain(squash("Altbestand (nicht bestätigt)"));
    expect(legacy).not.toContain(squash("Bestätigt (Formularfassung und Sitzung nachgewiesen)"));

    const confirmed = squash(await extractPdfText((await render()).bytes));
    expect(confirmed).toContain(squash("Bestätigt (Formularfassung und Sitzung nachgewiesen)"));
    expect(confirmed).not.toContain(squash("Altbestand"));
  });

  test("prints the snapshot identity and generator version for later verification", async () => {
    const { bytes, stored } = await render();
    const text = squash(await extractPdfText(bytes));
    expect(text).toContain(stored.snapshotSha256);
    expect(text).toContain(FIXTURE_SUBMISSION_ID);
    expect(text).toContain(squash(RECEIPT_GENERATOR_VERSION));
  });

  test("is deterministic: the same snapshot renders to byte-identical output", async () => {
    const first = await render({ values: FULL_VALUES });
    const second = await render({ values: FULL_VALUES });
    expect(Buffer.from(first.bytes).equals(Buffer.from(second.bytes))).toBe(true);
  });

  test("document dates come from the snapshot, not from the clock", async () => {
    const { bytes } = await render({ submittedAt: "2026-03-05T12:00:00.000000Z" });
    const doc = await PDFDocument.load(bytes, { updateMetadata: false });
    expect(doc.getCreationDate()?.toISOString()).toBe("2026-03-05T12:00:00.000Z");
    expect(doc.getModificationDate()?.toISOString()).toBe("2026-03-05T12:00:00.000Z");
  });

  test("a different snapshot renders to different bytes", async () => {
    const a = await render({ values: { "personal.first_name": "Anna" } });
    const b = await render({ values: { "personal.first_name": "Berta" } });
    expect(Buffer.from(a.bytes).equals(Buffer.from(b.bytes))).toBe(false);
  });
});

describe("PowerPeople branding (receipt-pdf/2)", () => {
  test("new receipts use generator version receipt-pdf/2", () => {
    expect(RECEIPT_GENERATOR_VERSION).toBe("receipt-pdf/2");
  });

  test("the PowerPeople logo is embedded once and drawn on every page", async () => {
    const { bytes } = await render({ values: FULL_VALUES });
    const doc = await PDFDocument.load(bytes, { updateMetadata: false });
    const images = doc.context
      .enumerateIndirectObjects()
      .filter(([, object]) => object instanceof PDFRawStream && object.dict.get(PDFName.of("Subtype")) === PDFName.of("Image"));
    // One logo image plus its soft mask (the PNG has an alpha channel), regardless of page count.
    expect(images.length).toBeGreaterThanOrEqual(1);
    expect(images.length).toBeLessThanOrEqual(2);
    for (const page of doc.getPages()) {
      const xobjects = page.node.Resources()?.lookup(PDFName.of("XObject"));
      expect(xobjects).toBeDefined();
    }
    expect(doc.getPageCount()).toBeGreaterThan(1);
  });

  test("the logo asset has enough resolution for print at the drawn size (>= 300 dpi)", () => {
    const png = readFileSync(path.join(process.cwd(), "lib", "receipt", "assets", "powerpeople-logo.png"));
    expect(png.subarray(1, 4).toString("ascii")).toBe("PNG");
    const width = png.readUInt32BE(16);
    const height = png.readUInt32BE(20);
    const drawnHeightPt = 34;
    const dpi = (height / drawnHeightPt) * 72;
    expect(dpi).toBeGreaterThanOrEqual(300);
    expect(width / height).toBeCloseTo(480 / 209, 2);
  });

  test("keeps the evidence identifiers, confidentiality line and page numbers", async () => {
    const { bytes, stored } = await render({ values: FULL_VALUES });
    const pages = await extractPdfPages(bytes);
    const total = pages.length;
    pages.forEach((text, index) => {
      expect(squash(text)).toContain(squash(`Seite ${index + 1} von ${total}`));
      expect(squash(text)).toContain("Vertraulich");
      expect(squash(text)).toContain(stored.snapshotSha256.slice(0, 12));
    });
    const all = squash(pages.join("\n"));
    expect(all).toContain(stored.snapshotSha256);
    expect(all).toContain(FIXTURE_SUBMISSION_ID);
  });

  test("rendering never alters the stored snapshot or its hash", async () => {
    const stored = toStoredEvidence(buildSnapshotFixture({ values: FULL_VALUES }));
    const canonicalBefore = stored.snapshotCanonical;
    await renderSubmissionReceipt(parseStoredSnapshot(stored), {
      submissionId: stored.submissionId,
      snapshotSha256: stored.snapshotSha256,
    });
    expect(stored.snapshotCanonical).toBe(canonicalBefore);
    expect(() => parseStoredSnapshot(stored)).not.toThrow();
  });

  test("very long names wrap instead of clipping", async () => {
    const longName = "Maximiliana-Alexandra Katharina von und zu Musterhausen-Beispielstein-Langenfeld";
    const { bytes } = await render({ values: { "personal.last_name": longName } });
    expect(squash(await extractPdfText(bytes))).toContain(squash(longName));
  });
});

describe("parseStoredSnapshot", () => {
  test("rejects a snapshot whose text no longer matches its stored hash", () => {
    const stored = toStoredEvidence(buildSnapshotFixture());
    const tampered = { ...stored, snapshotCanonical: stored.snapshotCanonical.replace("Wert", "Wort") };
    expect(() => parseStoredSnapshot(tampered)).toThrow(SnapshotIntegrityError);
  });

  test("rejects a snapshot whose row metadata disagrees with its content", () => {
    const stored = toStoredEvidence(buildSnapshotFixture());
    expect(() => parseStoredSnapshot({ ...stored, evidenceLevel: "legacy_unconfirmed" })).toThrow(SnapshotIntegrityError);
    expect(() => parseStoredSnapshot({ ...stored, formVersion: "2020-01-01-v1" })).toThrow(SnapshotIntegrityError);
  });

  test("rejects a snapshot that does not have the documented shape", () => {
    const stored = toStoredEvidence(buildSnapshotFixture({ mutate: (snapshot) => delete snapshot.declarations }));
    expect(() => parseStoredSnapshot(stored)).toThrow(SnapshotIntegrityError);
  });

  test("the error never carries snapshot content", () => {
    const stored = toStoredEvidence(buildSnapshotFixture({ values: { "bank.iban": "DE89370400440532013000" } }));
    try {
      parseStoredSnapshot({ ...stored, snapshotSha256: "0".repeat(64) });
      throw new Error("expected failure");
    } catch (error) {
      expect(String(error)).not.toContain("DE89");
      expect((error as SnapshotIntegrityError).code).toBe("snapshot_integrity");
    }
  });
});
