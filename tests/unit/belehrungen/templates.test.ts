import { readFileSync } from "fs";
import { createHash } from "crypto";
import { describe, expect, test, vi } from "vitest";

// "server-only" throws unconditionally outside a Next.js server bundle —
// neutralized the same way every other server-only unit test in this
// project already does (see tests/unit/office/applicant-detail-service.test.ts).
vi.mock("server-only", () => ({}));

import {
  findBelehrungTemplate,
  resolveTemplateSourcePath,
  getCurrentTemplateVersion,
  CURRENT_TEMPLATE_VERSION_BY_TYPE,
} from "@/lib/belehrungen/templates";

function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

describe("belehrungen template registry", () => {
  test("exactly two V1 templates are registered — no Erstbelehrung", () => {
    expect(findBelehrungTemplate("sicherheitsbelehrung", "2026-08-28-v1")).toBeDefined();
    expect(findBelehrungTemplate("folgebelehrung", "2026-08-28-v1")).toBeDefined();
    // @ts-expect-error - deliberately probing an unsupported type at the type-safety boundary
    expect(findBelehrungTemplate("erstbelehrung", "2026-08-28-v1")).toBeUndefined();
  });

  test("unknown template version returns undefined rather than a stale entry", () => {
    expect(findBelehrungTemplate("sicherheitsbelehrung", "1999-01-01-v1")).toBeUndefined();
  });

  test.each([
    ["sicherheitsbelehrung", "32c0f02bd4266d6f7369d9f9bf0fb472105a9bc1ad0a41f3c19f0bdc302e58d8"],
    ["folgebelehrung", "ad138604afb94a09179b5f7372a8882455de92dd87fd26f092d048750ed88679"],
  ] as const)("%s's expectedSha256 matches the actual committed source file on disk", (type, expectedSha256) => {
    const template = findBelehrungTemplate(type, "2026-08-28-v1")!;
    expect(template.expectedSha256).toBe(expectedSha256);
    const bytes = readFileSync(resolveTemplateSourcePath(template));
    expect(sha256Hex(bytes)).toBe(expectedSha256);
  });

  test.each(["sicherheitsbelehrung", "folgebelehrung"] as const)(
    "%s's sourcePath resolves to a real, readable file",
    (type) => {
      const template = findBelehrungTemplate(type, "2026-08-28-v1")!;
      expect(() => readFileSync(resolveTemplateSourcePath(template))).not.toThrow();
    },
  );

  test.each(["sicherheitsbelehrung", "folgebelehrung"] as const)(
    "%s pins expectedPageCount=2, A4 dimensions, and zero rotation",
    (type) => {
      const template = findBelehrungTemplate(type, "2026-08-28-v1")!;
      expect(template.expectedPageCount).toBe(2);
      expect(template.expectedPageSize).toEqual({ width: 595.32001, height: 841.92004 });
      expect(template.expectedPageRotation).toBe(0);
      expect(template.pageIndex).toBe(1);
    },
  );

  test("every anchor field pins a positive maxWidth (shrink-to-fit boundary, never unbounded)", () => {
    for (const type of ["sicherheitsbelehrung", "folgebelehrung"] as const) {
      const template = findBelehrungTemplate(type, "2026-08-28-v1")!;
      for (const field of template.fields) {
        if (field.kind === "anchor") {
          expect(field.insertion.maxWidth).toBeGreaterThan(0);
        }
      }
    }
  });

  describe("getCurrentTemplateVersion — explicit, not derived by sorting", () => {
    test("returns the current Sicherheitsbelehrung version", () => {
      expect(getCurrentTemplateVersion("sicherheitsbelehrung")).toBe("2026-08-28-v1");
    });

    test("returns the current Folgebelehrung version", () => {
      expect(getCurrentTemplateVersion("folgebelehrung")).toBe("2026-08-28-v1");
    });

    test("exactly one current version is declared per type — both known types present, no extras", () => {
      expect(Object.keys(CURRENT_TEMPLATE_VERSION_BY_TYPE).sort()).toEqual(["folgebelehrung", "sicherheitsbelehrung"]);
    });

    test("registry consistency: every declared current version actually exists in the template registry", () => {
      for (const type of Object.keys(CURRENT_TEMPLATE_VERSION_BY_TYPE) as Array<
        keyof typeof CURRENT_TEMPLATE_VERSION_BY_TYPE
      >) {
        const version = CURRENT_TEMPLATE_VERSION_BY_TYPE[type];
        expect(findBelehrungTemplate(type, version)).toBeDefined();
      }
    });

    test("an unsupported type is a TypeScript-level error, not a runtime lookup miss", () => {
      // CURRENT_TEMPLATE_VERSION_BY_TYPE is typed Record<BelehrungType, string> —
      // there is no runtime branch to test for "unknown type" because the type
      // system itself makes every valid BelehrungType present by construction.
      // @ts-expect-error - "infektionsbelehrung" is not a BelehrungType
      expect(CURRENT_TEMPLATE_VERSION_BY_TYPE["infektionsbelehrung"]).toBeUndefined();
    });
  });
});
