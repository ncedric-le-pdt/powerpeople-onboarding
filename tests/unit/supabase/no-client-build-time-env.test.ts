import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";

// Regression guard. process.env.NEXT_PUBLIC_* in browser code is replaced
// at `next build` time; a build without the variable leaves a runtime read
// that is undefined in the browser. For the document upload that meant no
// PUT was ever sent and every upload failed. Browser components must get
// such values from the server (props or Server Action results) instead.
function listFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? listFiles(full) : [full];
  });
}

describe("client components", () => {
  test("never read NEXT_PUBLIC_ environment variables", () => {
    const offenders = listFiles(path.join(process.cwd(), "components"))
      .filter((file) => /\.(ts|tsx)$/.test(file))
      .filter((file) => /process\.env\.NEXT_PUBLIC_/.test(readFileSync(file, "utf8")))
      .map((file) => path.relative(process.cwd(), file));

    expect(offenders).toEqual([]);
  });
});
