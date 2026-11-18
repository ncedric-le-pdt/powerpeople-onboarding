#!/usr/bin/env node
// Operator tool for the zvoove OSH mapping of the two Belehrungen (see docs/belehrungen-osh.md).
// Talks to the app's own loopback operator route; it holds no zvoove or database credentials.
//
//   node scripts/belehrungen/osh-mapping.mjs status
//   node scripts/belehrungen/osh-mapping.mjs catalog --type safety|health
//   node scripts/belehrungen/osh-mapping.mjs propose --training sicherheit|folgebelehrung \
//        --type safety|health --key <catalog key> --by "<your name>"
//   node scripts/belehrungen/osh-mapping.mjs approve --proposal <id> --by "<approver name>" \
//        --statement "<the exact sentence printed by propose>"
//   node scripts/belehrungen/osh-mapping.mjs revoke --training <t> --by "<name>" --reason "<why>"
//
// `status` and `catalog` only read (catalog reads the live zvoove catalog). `propose`, `approve` and `revoke`
// write to PowerPeople's own audit/mapping tables, never to zvoove. `approve` refuses to run without the
// exact approval sentence: nothing here picks, guesses or defaults a key.
//
// Environment: BELEHRUNGEN_OSH_OPERATOR_SECRET (required), APP_INTERNAL_URL (default http://127.0.0.1:3000).

import { parseArgs } from "node:util";

const [command, ...rest] = process.argv.slice(2);
const { values } = parseArgs({
  args: rest,
  options: {
    type: { type: "string" },
    training: { type: "string" },
    key: { type: "string" },
    by: { type: "string" },
    proposal: { type: "string" },
    statement: { type: "string" },
    reason: { type: "string" },
  },
});

function fail(message) {
  console.error(`error: ${message}`);
  process.exit(1);
}

const secret = process.env.BELEHRUNGEN_OSH_OPERATOR_SECRET;
if (!secret) fail("BELEHRUNGEN_OSH_OPERATOR_SECRET is required");
const base = (process.env.APP_INTERNAL_URL || "http://127.0.0.1:3000").replace(/\/$/, "");
if (!/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(base)) {
  fail("APP_INTERNAL_URL must be a loopback address: the operator route is never reached over the network");
}

async function call(method, query, body) {
  const response = await fetch(`${base}/api/internal/belehrung-osh-mapping${query}`, {
    method,
    headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = { raw: text.slice(0, 200) };
  }
  if (!response.ok) fail(`HTTP ${response.status}: ${JSON.stringify(parsed)}`);
  return parsed;
}

const need = (name) => values[name] || fail(`--${name} is required`);

switch (command) {
  case "status":
    console.log(JSON.stringify(await call("GET", ""), null, 2));
    break;
  case "catalog":
    console.log(JSON.stringify((await call("GET", `?catalog=${encodeURIComponent(need("type"))}`)).catalog, null, 2));
    break;
  case "propose": {
    const result = await call("POST", "", {
      action: "propose",
      training: need("training"),
      oshType: need("type"),
      key: need("key"),
      proposedBy: need("by"),
    });
    console.log(JSON.stringify(result, null, 2));
    console.log("\nTo activate this mapping, approve it with exactly this sentence:\n  " + result.statement);
    break;
  }
  case "approve":
    console.log(
      JSON.stringify(
        await call("POST", "", { action: "approve", proposalId: need("proposal"), approvedBy: need("by"), statement: need("statement") }),
        null,
        2,
      ),
    );
    break;
  case "revoke":
    console.log(
      JSON.stringify(await call("POST", "", { action: "revoke", training: need("training"), revokedBy: need("by"), reason: need("reason") }), null, 2),
    );
    break;
  default:
    fail("usage: osh-mapping.mjs status | catalog | propose | approve | revoke (see the header of this file)");
}
