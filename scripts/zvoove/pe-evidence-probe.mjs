#!/usr/bin/env node
// Read-only evidence probe for the Einreichungsnachweis (PE) destination.
//
// Safety properties (asserted by tests/unit/scripts/pe-evidence-probe.test.ts):
//   - the only HTTP method used is GET, on exactly one fixed path per mode; there is no body
//   - redirects are refused, so the bearer token can never be forwarded to another host
//   - 10 s timeout, the same as lib/zvoove/http-client.ts
//   - output is a closed set of lines: HTTP status, counts, Kontakt type codes and field NAMES.
//     No response body, id, name, subject, file name, header or the API key is ever printed,
//     and error messages are mapped to fixed codes, never echoed.
//
// Usage (see docs/submission-receipt.md for the shell-history-safe way to supply the key):
//   node scripts/zvoove/pe-evidence-probe.mjs candidate <candidateId>
//   node scripts/zvoove/pe-evidence-probe.mjs employee <employeeId>

// Same server and Bearer scheme as lib/zvoove/config.ts and lib/zvoove/http-client.ts.
export const BASE_URL = "https://api.zvoove.cloud";
export const TIMEOUT_MS = 10_000;

const PATHS = {
  // Same endpoint the candidate adapter lists Kontakte with (candidate-document-adapter.ts).
  candidate: (id) => `/temp-staffing-de/v1/candidates/${id}/contacts`,
  // Same endpoint the employee adapter lists documents with (employee-document-adapter.ts).
  employee: (id) => `/temp-staffing-de/v5/employees/${id}/documents`,
};

// Contact type codes are short business codes (AE, IS, GB, PE ...). Anything else is not printed.
const TYPE_CODE = /^[A-Za-z0-9_-]{1,8}$/;
// Field names are API schema keys. Anything unusual is not printed.
const FIELD_NAME = /^[A-Za-z][A-Za-z0-9_]{0,40}$/;

/**
 * Runs one probe. Returns { exitCode, lines }; performs no logging itself.
 * `fetchImpl` is injectable for tests.
 */
export async function runProbe({ kind, id, apiKey, fetchImpl = fetch }) {
  if (!apiKey || !(kind in PATHS) || !/^\d{1,12}$/.test(id ?? "")) {
    return { exitCode: 2, lines: ["usage: node scripts/zvoove/pe-evidence-probe.mjs <candidate|employee> <numeric id>  (ZVOOVE_API_KEY must be set)"] };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let response;
  try {
    response = await fetchImpl(`${BASE_URL}${PATHS[kind](id)}`, {
      method: "GET",
      headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
      redirect: "error",
      signal: controller.signal,
    });
  } catch (err) {
    const timedOut = err instanceof Error && err.name === "AbortError";
    return { exitCode: 1, lines: [timedOut ? "result: timeout" : "result: network_error"] };
  } finally {
    clearTimeout(timer);
  }

  const lines = [`http_status: ${response.status}`];
  if (response.status === 401 || response.status === 403) return { exitCode: 1, lines: [...lines, "result: authentication_failed"] };
  if (response.status === 404) return { exitCode: 1, lines: [...lines, "result: not_found"] };
  if (!response.ok) return { exitCode: 1, lines: [...lines, "result: unexpected_status"] };

  let body;
  try {
    body = await response.json();
  } catch {
    return { exitCode: 1, lines: [...lines, "result: unexpected_response"] };
  }

  // Candidate Kontakte: a bare array. Employee documents: a paged object { data: [...] }.
  const items = kind === "candidate" ? body : body?.data;
  if (!Array.isArray(items) || items.some((item) => item === null || typeof item !== "object" || Array.isArray(item))) {
    return { exitCode: 1, lines: [...lines, "result: unexpected_response"] };
  }
  lines.push(`item_count: ${items.length}`);

  if (kind === "candidate") {
    const tally = {};
    for (const item of items) {
      const code = typeof item.contactTypeId === "string" && TYPE_CODE.test(item.contactTypeId) ? item.contactTypeId : "(other)";
      tally[code] = (tally[code] ?? 0) + 1;
    }
    lines.push(`contact_type_tally: ${JSON.stringify(tally)}`);
    lines.push(`has_PE_kontakt: ${"PE" in tally}`);
  } else {
    const names = new Set();
    for (const item of items) for (const key of Object.keys(item)) if (FIELD_NAME.test(key)) names.add(key);
    lines.push(`document_field_names: ${JSON.stringify([...names].sort())}`);
  }
  lines.push("result: ok");
  return { exitCode: 0, lines };
}

import { fileURLToPath } from "node:url";
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [kind, id] = process.argv.slice(2);
  const { exitCode, lines } = await runProbe({ kind, id, apiKey: process.env.ZVOOVE_API_KEY });
  for (const line of lines) console.log(line);
  process.exitCode = exitCode;
}
