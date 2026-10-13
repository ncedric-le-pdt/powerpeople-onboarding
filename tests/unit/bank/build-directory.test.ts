import { describe, expect, test } from "vitest";
import { BLZ_HEADER, buildDirectory, parseBlzCsv, parseCsv, serializeDirectory } from "../../../scripts/bank-directory/build-directory.mjs";

// The generator that turns the Bundesbank CSV into lib/data/german-bank-directory.json.

type Row = { code: string; merkmal?: string; name?: string; bic?: string; change?: string };

function csv(rows: Row[], header: string[] = BLZ_HEADER): Buffer {
  const lines = [header.join(";")];
  for (const row of rows) {
    lines.push(
      [
        `"${row.code}"`,
        `"${row.merkmal ?? "1"}"`,
        `"${row.name ?? "Testbank"}"`,
        '"10115"',
        '"Berlin"',
        '"Testbank, Berlin"',
        "",
        row.bic === undefined ? '"TESTDEFFXXX"' : `"${row.bic}"`,
        '"09"',
        '"000001"',
        `"${row.change ?? "U"}"`,
        '"0"',
        '"00000000"',
      ].join(";"),
    );
  }
  return Buffer.from(lines.join("\r\n") + "\r\n", "latin1");
}

/** At least 3,000 distinct payment records, as the real file has. */
function bulk(extra: Row[] = [], count = 3100): Row[] {
  const rows: Row[] = [];
  for (let i = 0; i < count; i += 1) rows.push({ code: String(10_000_000 + i) });
  return [...rows, ...extra];
}

const OPTIONS = { validFrom: "2026-09-07", validUntil: "2026-12-06", retrieved: "2026-10-13" };

describe("parseCsv", () => {
  test("splits on ';', honours quotes and CRLF, and keeps empty fields", () => {
    expect(parseCsv('"a";"b;c";;"d""e"\r\n"x";"y";"z";""\r\n')).toEqual([
      ["a", "b;c", "", 'd"e'],
      ["x", "y", "z", ""],
    ]);
  });
});

describe("parseBlzCsv / buildDirectory", () => {
  test("keeps the Merkmal-1 record of each Bankleitzahl and ignores Merkmal 2", () => {
    const { primary, secondaryRecords } = parseBlzCsv(
      csv(bulk([{ code: "37040044", name: "Commerzbank", bic: "COBADEFFXXX" }, { code: "37040044", merkmal: "2", name: "Commerzbank Filiale", bic: "COBADEFFXXX" }])),
    );
    expect(primary.get("37040044")).toMatchObject({ name: "Commerzbank", bic: "COBADEFFXXX" });
    expect(secondaryRecords).toBe(1);
  });

  test("copies name and BIC verbatim, decoding ISO-8859-1 umlauts", () => {
    const directory = buildDirectory(csv(bulk([{ code: "50000001", name: "Bank für Kirche und Diakonie - KD-Bank" }])), OPTIONS);
    expect(directory.banks["50000001"]).toEqual(["Bank für Kirche und Diakonie - KD-Bank", "TESTDEFFXXX"]);
  });

  test("an empty BIC becomes null - it is never invented", () => {
    const directory = buildDirectory(csv(bulk([{ code: "50000002", bic: "" }])), OPTIONS);
    expect(directory.banks["50000002"][1]).toBeNull();
    expect(directory.meta.withoutBic).toBe(1);
  });

  test("a Merkmal-1 record marked 'D' (deleted at this date) is excluded and listed", () => {
    const directory = buildDirectory(csv(bulk([{ code: "50000003", change: "D" }])), OPTIONS);
    expect(directory.banks["50000003"]).toBeUndefined();
    expect(directory.meta.deletedAtThisDate).toEqual(["50000003"]);
  });

  test("records metadata: source, attribution, checksum of the exact input bytes, validity, counts", () => {
    const input = csv(bulk());
    const directory = buildDirectory(input, OPTIONS);
    expect(directory.meta).toMatchObject({
      attribution: "Quelle: Deutsche Bundesbank",
      validFrom: "2026-09-07",
      validUntil: "2026-12-06",
      retrievedAt: "2026-10-13",
      recordCount: 3100,
    });
    expect(directory.meta.sourceSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(buildDirectory(input, OPTIONS).meta.sourceSha256).toBe(directory.meta.sourceSha256);
  });

  test("the output is deterministic and sorted regardless of the order in the file", () => {
    const rows = bulk([{ code: "99999990", name: "Zuletzt" }]);
    const forward = buildDirectory(csv(rows), OPTIONS);
    const backward = buildDirectory(csv([...rows].reverse()), OPTIONS);
    // the checksum is of the input bytes, so it differs with a different file; the bank data does not
    expect(JSON.stringify(forward.banks)).toBe(JSON.stringify(backward.banks));
    const codes = Object.keys(forward.banks);
    expect(codes).toEqual([...codes].sort());
    expect(serializeDirectory(forward)).toBe(serializeDirectory(buildDirectory(csv(rows), OPTIONS)));
  });

  test.each([
    ["an unexpected header", () => csv(bulk(), ["Bankleitzahl", "Merkmal"]), /Unexpected header/],
    ["a different column name", () => csv(bulk(), BLZ_HEADER.map((h: string, i: number) => (i === 7 ? "SWIFT" : h))), /Unexpected header/],
    ["a wrong field count", () => Buffer.concat([csv(bulk()), Buffer.from('"1";"1"\r\n', "latin1")]), /expected 13 fields/],
    ["a malformed Bankleitzahl", () => csv(bulk([{ code: "1234567" }])), /invalid Bankleitzahl/],
    ["an invalid Merkmal", () => csv(bulk([{ code: "50000004", merkmal: "3" }])), /invalid Merkmal/],
    ["an invalid Änderungskennzeichen", () => csv(bulk([{ code: "50000005", change: "X" }])), /Änderungskennzeichen/],
    ["a malformed BIC", () => csv(bulk([{ code: "50000006", bic: "not-a-bic" }])), /invalid BIC/],
    ["an empty bank name", () => csv(bulk([{ code: "50000007", name: " " }])), /empty Bezeichnung/],
    ["two Merkmal-1 records for one Bankleitzahl", () => csv(bulk([{ code: "50000008" }, { code: "50000008" }])), /more than one Merkmal 1/],
    ["a Bankleitzahl that only has Merkmal 2", () => csv(bulk([{ code: "50000009", merkmal: "2" }])), /no Merkmal 1/],
    ["a truncated file", () => csv(bulk([], 100)), /truncated/],
  ])("refuses %s", (_label, make, message) => {
    expect(() => parseBlzCsv(make())).toThrow(message);
  });

  test("refuses missing or inconsistent dates", () => {
    expect(() => buildDirectory(csv(bulk()), { ...OPTIONS, validFrom: "07.09.2026" })).toThrow(/valid-from/);
    expect(() => buildDirectory(csv(bulk()), { ...OPTIONS, validUntil: "2026-09-01" })).toThrow(/before/);
    expect(() => buildDirectory(csv(bulk()), { ...OPTIONS, retrieved: undefined })).toThrow(/retrieved/);
  });
});
