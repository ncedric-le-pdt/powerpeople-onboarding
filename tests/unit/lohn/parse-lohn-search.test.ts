import { describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({}) }));
vi.mock("@/lib/office/document-review-service", () => ({ deliverRejectionNotification: vi.fn() }));
vi.mock("@/lib/supabase/urls", () => ({ toPublicStorageUrl: (url: string) => url }));

import { parseLohnSearch } from "@/lib/lohn/review-service";

describe("parseLohnSearch", () => {
  test("returns null for missing, empty and whitespace-only input", () => {
    expect(parseLohnSearch(undefined)).toBeNull();
    expect(parseLohnSearch("")).toBeNull();
    expect(parseLohnSearch("   \t\n ")).toBeNull();
    expect(parseLohnSearch([])).toBeNull();
  });

  test("trims and collapses whitespace", () => {
    expect(parseLohnSearch("  Anna \t  Beispiel  ")).toBe("Anna Beispiel");
  });

  test("uses the first value of an array", () => {
    expect(parseLohnSearch(["Anna", "Bert"])).toBe("Anna");
  });

  test("cuts to 100 characters", () => {
    const result = parseLohnSearch("a".repeat(150));
    expect(result).toHaveLength(100);
  });

  test("keeps wildcard characters untouched (the RPC escapes them)", () => {
    expect(parseLohnSearch("50%_x")).toBe("50%_x");
  });
});
