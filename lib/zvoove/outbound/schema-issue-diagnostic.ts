import type { ZodError } from "zod";

// Safe description of WHY a zvoove response failed schema validation: the
// schema field path, the Zod issue code and the JSON type that was received.
// Never a value, a message, or a key name the response (not our schema)
// supplied: paths come from our own z.object() keys, array indices collapse
// to "[]", and the received type is computed here from the data, not taken
// from Zod.

export type SchemaIssue = {
  path: string;
  code: string;
  received: "string" | "number" | "boolean" | "null" | "missing" | "object" | "array" | "other";
};

const MAX_ISSUES = 8;
const KEY_PATTERN = /^[A-Za-z][A-Za-z0-9]{0,39}$/;
const KNOWN_ISSUE_CODES: ReadonlySet<string> = new Set([
  "invalid_type",
  "invalid_value",
  "invalid_format",
  "too_small",
  "too_big",
  "not_multiple_of",
  "unrecognized_keys",
  "invalid_union",
  "invalid_key",
  "invalid_element",
  "custom",
]);

function receivedType(data: unknown, path: readonly PropertyKey[]): SchemaIssue["received"] {
  let current: unknown = data;
  for (const segment of path) {
    if (current === null || typeof current !== "object") {
      return "missing";
    }
    if (Array.isArray(current)) {
      current = typeof segment === "number" ? current[segment] : undefined;
    } else {
      current = Object.hasOwn(current, segment) ? (current as Record<PropertyKey, unknown>)[segment] : undefined;
    }
    if (current === undefined) {
      return "missing";
    }
  }
  if (current === undefined) return "missing";
  if (current === null) return "null";
  if (Array.isArray(current)) return "array";
  switch (typeof current) {
    case "string":
    case "number":
    case "boolean":
    case "object":
      return typeof current as SchemaIssue["received"];
    default:
      return "other";
  }
}

/** Never throws; any unexpected shape yields an empty list. */
export function describeSchemaIssues(error: ZodError, data: unknown): SchemaIssue[] {
  try {
    const seen = new Set<string>();
    const issues: SchemaIssue[] = [];
    for (const issue of error.issues) {
      const path = issue.path.map((segment) => (typeof segment === "number" ? "[]" : KEY_PATTERN.test(String(segment)) ? String(segment) : "?")).join(".");
      const code = KNOWN_ISSUE_CODES.has(issue.code) ? issue.code : "other";
      const entry: SchemaIssue = { path: path || "(root)", code, received: receivedType(data, issue.path) };
      const key = `${entry.path}|${entry.code}|${entry.received}`;
      if (!seen.has(key)) {
        seen.add(key);
        issues.push(entry);
      }
      if (issues.length >= MAX_ISSUES) break;
    }
    return issues;
  } catch {
    return [];
  }
}
