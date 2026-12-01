import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";

const MIGRATIONS = path.join(process.cwd(), "supabase", "migrations");
const read = (file: string) => readFileSync(path.join(MIGRATIONS, file), "utf8");
const withoutComments = (sql: string) => sql.replace(/--.*$/gm, "");

describe("Hamburg migrations", () => {
  test("the enum migration contains only the new value, so it can run on its own", () => {
    expect(withoutComments(read("20261204090000_branch_hamburg.sql")).trim()).toBe(
      "alter type public.branch_enum add value 'Hamburg';",
    );
  });

  // Discovery polls exactly the mapped offices. Hamburg's office id is not verified yet, so no
  // migration may map one: mapping is a later, separately approved operational step.
  test("the only Zvoove office a migration maps is the seeded Mannheim one", () => {
    const inserts = readdirSync(MIGRATIONS)
      .flatMap((file) =>
        [...withoutComments(read(file)).matchAll(/insert\s+into\s+(?:public\.)?zvoove_office_branches\b[^;]*;/gi)],
      )
      .map((match) => match[0].replace(/\s+/g, " "));
    expect(inserts).toEqual([
      "insert into public.zvoove_office_branches (zvoove_office_id, branch) values (100, 'Mannheim');",
    ]);
  });
});
