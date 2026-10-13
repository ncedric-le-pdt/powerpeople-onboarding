import { createHash } from "node:crypto";
import { canonicalJson } from "@/lib/utils/canonical-json";
import { RELEASED_FORM_CATALOGS, type FormCatalog } from "@/lib/onboarding/form-catalog";

// Hashing and seed-SQL rendering for the versioned form catalogs. Node only
// (node:crypto) — never import this from a client component.

/** The canonical text of a catalog: exactly what onboarding_form_versions.catalog_canonical stores. */
export function catalogCanonicalText(catalog: FormCatalog): string {
  return canonicalJson(catalog);
}

/** SHA-256 (lowercase hex) over the UTF-8 bytes of the canonical text. */
export function catalogSha256(catalog: FormCatalog): string {
  return createHash("sha256").update(catalogCanonicalText(catalog), "utf8").digest("hex");
}

export function formCatalogSeedFileName(version: string): string {
  // 2026-10-26-v1 -> form_catalog_2026_10_26_v1
  return `form_catalog_${version.replace(/-/g, "_")}`;
}

/**
 * The exact content of a catalog seed migration. Deterministic: a unit test
 * compares the committed migration file with this output, so the file can
 * never drift from lib/onboarding/form-catalog.ts. Regenerate with
 *   UPDATE_FORM_CATALOG_SEED=1 npx vitest run tests/unit/onboarding/form-catalog-seed.test.ts
 */
export function renderFormCatalogSeedSql(entry: {
  version: string;
  catalog: FormCatalog;
  legacyBound: boolean;
}): string {
  const canonical = catalogCanonicalText(entry.catalog);
  if (canonical.includes("$catalog$")) {
    throw new Error("catalog text contains the dollar-quote tag");
  }
  return `-- GENERATED FILE — do not edit by hand.
-- Source: lib/onboarding/form-catalog.ts (version ${entry.version}).
-- Regenerate: UPDATE_FORM_CATALOG_SEED=1 npx vitest run tests/unit/onboarding/form-catalog-seed.test.ts
--
-- Seeds the immutable questionnaire catalog for form version ${entry.version}.
-- The stored text IS the canonical JSON that catalog_jcs_sha256 hashes; the
-- table's CHECK constraints verify catalog = text::jsonb and the hash.
-- legacy_bound = ${entry.legacyBound}: ${
    entry.legacyBound
      ? "the already-deployed application (five-argument submit RPC) shows exactly this wording."
      : "not bound to legacy callers."
  }
-- Immutable once released: a change of wording, options or applicability is a NEW version.

insert into public.onboarding_form_versions
  (form_version, catalog_canonical, catalog, catalog_jcs_sha256, legacy_bound)
select '${entry.version}', c, c::jsonb, '${catalogSha256(entry.catalog)}', ${entry.legacyBound}
from (select $catalog$${canonical}$catalog$::text as c) x;
`;
}

export { RELEASED_FORM_CATALOGS };
