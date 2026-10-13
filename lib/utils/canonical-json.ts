// Canonical JSON, used to hash immutable, versioned content (the onboarding
// form catalog) identically in TypeScript and in the database.
//
// Definition (RFC 8785-style, restricted to what the catalog uses):
//   - object keys sorted ascending by UTF-16 code unit, recursively
//   - no insignificant whitespace
//   - strings serialized by JSON.stringify (non-ASCII characters stay as
//     literal UTF-8, never \u-escaped, except where JSON requires it)
//   - numbers must be integers; booleans and null as usual
//   - undefined properties are rejected, not dropped
// The resulting text is hashed as UTF-8 bytes.

export function canonicalJson(value: unknown): string {
  if (value === null) {
    return "null";
  }
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "string":
      return JSON.stringify(value);
    case "number":
      if (!Number.isSafeInteger(value)) {
        throw new Error("canonicalJson: only safe integers are allowed");
      }
      return String(value);
    case "object": {
      if (Array.isArray(value)) {
        return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
      }
      const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0,
      );
      return `{${entries
        .map(([key, item]) => {
          if (item === undefined) {
            throw new Error(`canonicalJson: undefined value for key "${key}"`);
          }
          return `${JSON.stringify(key)}:${canonicalJson(item)}`;
        })
        .join(",")}}`;
    }
    default:
      throw new Error(`canonicalJson: unsupported type ${typeof value}`);
  }
}
