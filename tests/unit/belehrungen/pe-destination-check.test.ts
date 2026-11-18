import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
  summarizeCandidateOverview,
  summarizeEmployeeContacts,
  summarizeEmployeeDocuments,
} from "../../../scripts/belehrungen/pe-destination-summary.mjs";

const SCRIPT_PATH = join(__dirname, "../../../scripts/belehrungen/zvoove-pe-destination-check.mjs");
const SCRIPT = readFileSync(SCRIPT_PATH, "utf8");

describe("zvoove PE destination check: read-only by construction", () => {
  test("the script performs only GET requests to the three documented paths", () => {
    const code = SCRIPT.split("\n").filter((line) => !line.trim().startsWith("//")).join("\n");
    expect(code).toContain('method: "GET"');
    expect(code).not.toMatch(/method:\s*["'](?!GET)/);
    expect(code).not.toMatch(/\b(POST|PUT|DELETE|PATCH)\b/);
    expect(code).not.toMatch(/FormData|\.upload|body:\s*JSON/);
    expect([...new Set(code.match(/\/temp-staffing-de\/[^`"'\s?]+/g))]).toEqual([
      "/temp-staffing-de/v1/employees/${id}/contacts",
      "/temp-staffing-de/v1/candidates/${id}/contacts/overview",
      "/temp-staffing-de/v5/employees/${id}/documents",
    ]);
  });

  test("the document list is read page by page from the ZERO-based first page, with a cap", () => {
    expect(SCRIPT).toContain("PageNumber=0&PageSize=40");
    expect(SCRIPT).toContain("totalPages");
    expect(SCRIPT).toContain("MAX_PAGES");
    expect(SCRIPT).not.toContain("PageNumber=1&PageSize=50");
  });

  test("the key is read from the environment and never printed", () => {
    expect(SCRIPT).toContain("process.env.ZVOOVE_API_KEY");
    expect(SCRIPT).not.toMatch(/console\.(log|error)\([^)]*apiKey/);
  });

  test("without a key or with a non-numeric id it stops before any request", () => {
    const run = (args: string[], env: Record<string, string>) =>
      spawnSync(process.execPath, [SCRIPT_PATH, ...args], { env: { PATH: process.env.PATH, ...env } as unknown as NodeJS.ProcessEnv, encoding: "utf8", timeout: 10_000 });
    expect(run([], {}).status).toBe(1);
    expect(run(["abc"], { ZVOOVE_API_KEY: "k" }).stderr).toContain("usage:");
    const noKey = run(["100006887"], {});
    expect(noKey.status).toBe(1);
    expect(noKey.stderr).toContain("ZVOOVE_API_KEY is not set");
  });
});

describe("summaries carry structure, never personal data", () => {
  const SECRET_TEXT = ["Max Mustermann", "Anruf wegen Vertrag", "geheimer Inhalt", "mustermann.pdf"];

  test("contacts: free-text subjects and contents are counted, short codes are reported", () => {
    const body = [
      { id: 1, subject: "PE", createdAt: "2026-03-01 10:00:00", completed: true, dispatcher: "X", direction: "Undefined", card: "c", articleId: 0, content: "geheimer Inhalt" },
      { id: 2, subject: "Anruf wegen Vertrag", createdAt: "2025-01-01", completed: false, dispatcher: "X", direction: "Incoming", card: "c", articleId: 0, content: "" },
    ];
    const summary = summarizeEmployeeContacts(200, body);
    expect(summary).toMatchObject({
      usable: true, count: 2, subjects: { PE: 1, "other (free text)": 1 }, withContent: 1, createdYears: { first: "2025", last: "2026" },
      hasTypeCategoryOrFileField: false,
    });
    const text = JSON.stringify(summary);
    for (const secret of SECRET_TEXT) expect(text).not.toContain(secret);
  });

  test("a contact list that carries a type, category or file field is flagged", () => {
    expect(summarizeEmployeeContacts(200, [{ id: 1, subject: "PE", contactTypeId: "PE" }]).hasTypeCategoryOrFileField).toBe(true);
  });

  test("candidate overview: the id echo is a boolean, not an identity proof", () => {
    const summary = summarizeCandidateOverview(200, [{ id: 5, candidateId: 100006887, subject: "PE", createdAt: "2026", completed: true }], "100006887");
    expect(summary).toMatchObject({ usable: true, count: 1, candidateIdEchoesRequest: true, subjects: { PE: 1 } });
    expect(summarizeCandidateOverview(200, [], "1").candidateIdEchoesRequest).toBeNull();
  });

  test("documents: names and file names never appear; groups, extensions and id pairs are counted", () => {
    const body = {
      metadata: { pageNumber: 1, pageSize: 50, totalPages: 1, totalRecords: 2 },
      data: [
        { contactId: 1, contactDbId: 2, fileName: "mustermann.pdf", employeeId: 100006887, firstName: "Max", lastName: "Mustermann", documentGroupName: "Dokumentenart A", createdAt: "2026-02-02" },
        { contactId: 3, contactDbId: 4, fileName: "scan", employeeId: 100006887, firstName: "Max", lastName: "Mustermann", documentGroupName: null, createdAt: "2024-02-02" },
      ],
    };
    const summary = summarizeEmployeeDocuments(200, body, "100006887");
    expect(summary).toMatchObject({
      usable: true, pageRecords: 2, totalRecords: 2, employeeIdEchoesRequest: true, withContactIdPair: 2,
      documentGroups: { "Dokumentenart A": 1, "(none)": 1 }, fileExtensions: { pdf: 1, none: 1 },
    });
    const text = JSON.stringify(summary);
    for (const secret of ["Max", "Mustermann", "mustermann.pdf", "scan"]) expect(text).not.toContain(secret);
  });

  test("a failing request is reported as a status with no body content", () => {
    expect(summarizeEmployeeContacts(404, { title: "Not Found for Max Mustermann" })).toEqual({ httpStatus: 404, usable: false, shape: "object" });
    expect(summarizeCandidateOverview(401, null, "1")).toEqual({ httpStatus: 401, usable: false, shape: "null" });
    expect(summarizeEmployeeDocuments(500, "oops", "1")).toEqual({ httpStatus: 500, usable: false, shape: "string" });
  });
});
