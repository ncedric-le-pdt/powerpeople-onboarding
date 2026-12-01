import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { RELEASED_FORM_CATALOGS } from "@/lib/onboarding/form-catalog";
import { renderFormCatalogSeedSql } from "@/lib/onboarding/form-catalog-hash";

// Every released catalog version has exactly one generated seed migration. This
// test keeps the committed file identical to what lib/onboarding/form-catalog.ts
// renders; with UPDATE_FORM_CATALOG_SEED=1 it (re)writes the file instead. A
// released version's file must never change content after it was applied
// anywhere — change the catalog = new version = new file.

const SEED_MIGRATION_FILES: Record<string, string> = {
  "2026-10-26-v1": "20261026091000_form_catalog_2026_10_26_v1.sql",
  "2026-10-26-v2": "20261027092000_form_catalog_2026_10_26_v2.sql",
  "2026-11-01-v3": "20261101090000_form_catalog_2026_11_01_v3.sql",
  "2026-11-05-v4": "20261105100000_form_catalog_2026_11_05_v4.sql",
  "2026-12-04-v5": "20261204091000_form_catalog_2026_12_04_v5.sql",
};

const MIGRATIONS_DIR = path.join(process.cwd(), "supabase", "migrations");

describe("form catalog seed migrations", () => {
  test("every released version has a registered seed migration file", () => {
    expect(Object.keys(SEED_MIGRATION_FILES).sort()).toEqual(
      RELEASED_FORM_CATALOGS.map((entry) => entry.version).sort(),
    );
  });

  for (const entry of RELEASED_FORM_CATALOGS) {
    test(`seed migration for ${entry.version} matches the catalog source`, () => {
      const file = path.join(MIGRATIONS_DIR, SEED_MIGRATION_FILES[entry.version]);
      const expected = renderFormCatalogSeedSql(entry);

      if (process.env.UPDATE_FORM_CATALOG_SEED === "1") {
        writeFileSync(file, expected, "utf8");
      }

      expect(existsSync(file)).toBe(true);
      expect(readFileSync(file, "utf8")).toBe(expected);
    });
  }

  test("exactly one released version is bound to legacy callers", () => {
    expect(RELEASED_FORM_CATALOGS.filter((entry) => entry.legacyBound)).toHaveLength(1);
  });
});
