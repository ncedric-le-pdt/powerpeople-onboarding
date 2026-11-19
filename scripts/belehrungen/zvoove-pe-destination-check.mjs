#!/usr/bin/env node
// READ-ONLY check of where a Belehrungen completion PDF can be stored in zvoove for one employee. Three GET
// requests, nothing else; no POST, PUT, DELETE or upload exists in this file.
//
//   node --env-file=.env.local scripts/belehrungen/zvoove-pe-destination-check.mjs 100006887
//
//   1. GET /temp-staffing-de/v1/employees/{id}/contacts
//   2. GET /temp-staffing-de/v1/candidates/{id}/contacts/overview
//   3. GET /temp-staffing-de/v5/employees/{id}/documents?PageNumber=<0..>&PageSize=40   (PageNumber is ZERO-BASED:
//      the default is page 0, and every page up to metadata.totalPages is read)
//
// The key is read from ZVOOVE_API_KEY (the same variable the application uses) and is never printed. The report
// contains HTTP statuses, field names and types, counts, years, short codes and document-group names: no names,
// subjects, contents, file names or dates of birth. A failing request is reported as a failure and nothing else
// is tried. The employee id is used for both resource types only to see what zvoove answers; it proves nothing
// about whether a candidate and an employee with the same number are the same person.

import {
  summarizeCandidateOverview,
  summarizeEmployeeContacts,
  summarizeEmployeeDocuments,
} from "./pe-destination-summary.mjs";

const BASE_URL = "https://api.zvoove.cloud";
const id = process.argv[2];
if (!id || !/^\d{1,10}$/.test(id)) {
  console.error("usage: zvoove-pe-destination-check.mjs <numeric employee id>");
  process.exit(1);
}
const apiKey = process.env.ZVOOVE_API_KEY;
if (!apiKey) {
  console.error("ZVOOVE_API_KEY is not set (run with --env-file=.env.local on the application server)");
  process.exit(1);
}

async function get(path) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const response = await fetch(`${BASE_URL}${path}`, {
      method: "GET",
      headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
      signal: controller.signal,
    });
    let body = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    return { status: response.status, body };
  } catch (error) {
    return { status: 0, body: null, failure: error instanceof Error && error.name === "AbortError" ? "timeout" : "network_error" };
  } finally {
    clearTimeout(timer);
  }
}

const report = {};
{
  const r = await get(`/temp-staffing-de/v1/employees/${id}/contacts`);
  report["1 GET employees/{id}/contacts"] = r.failure ? { failure: r.failure } : summarizeEmployeeContacts(r.status, r.body);
}
{
  const r = await get(`/temp-staffing-de/v1/candidates/${id}/contacts/overview`);
  report["2 GET candidates/{id}/contacts/overview"] = r.failure ? { failure: r.failure } : summarizeCandidateOverview(r.status, r.body, id);
}
{
  // PageNumber is zero-based (documented default 0). Read page 0, then every further page the metadata announces.
  const MAX_PAGES = 10;
  const first = await get(`/temp-staffing-de/v5/employees/${id}/documents?PageNumber=0&PageSize=40`);
  if (first.failure) {
    report["3 GET v5/employees/{id}/documents"] = { failure: first.failure };
  } else {
    let combined = first.body;
    let status = first.status;
    const pages = Number(first.body?.metadata?.totalPages ?? 1);
    for (let page = 1; status === 200 && page < Math.min(pages, MAX_PAGES); page += 1) {
      const next = await get(`/temp-staffing-de/v5/employees/${id}/documents?PageNumber=${page}&PageSize=40`);
      status = next.status;
      if (next.status === 200 && Array.isArray(next.body?.data)) combined = { ...combined, data: [...combined.data, ...next.body.data] };
    }
    const summary = summarizeEmployeeDocuments(status, combined, id);
    report["3 GET v5/employees/{id}/documents"] = { ...summary, pagesRead: Math.min(pages, MAX_PAGES), zeroBasedPaging: true };
  }
}
console.log(JSON.stringify(report, null, 2));
