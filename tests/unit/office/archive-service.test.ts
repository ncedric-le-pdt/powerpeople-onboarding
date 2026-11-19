import { describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ rpc: vi.fn() }) }));

import { buildArchiveHref, parseArchiveListParams } from "@/lib/office/archive-service";

describe("archive list params", () => {
  test("defaults, normalization and tampered values", () => {
    expect(parseArchiveListParams({})).toEqual({ search: null, outcome: null, page: 1 });
    expect(parseArchiveListParams({ search: "  anna ", outcome: "manuell_erledigt", page: "3" })).toEqual({
      search: "anna",
      outcome: "manuell_erledigt",
      page: 3,
    });
    expect(parseArchiveListParams({ outcome: "DROP", page: "-4" })).toEqual({ search: null, outcome: null, page: 1 });
  });

  test("href omits defaults and round-trips", () => {
    expect(buildArchiveHref({ search: null, outcome: null, page: 1 })).toBe("/office/archive");
    const params = { search: "anna", outcome: "nicht_angetreten" as const, page: 2 };
    expect(buildArchiveHref(params)).toBe("/office/archive?search=anna&outcome=nicht_angetreten&page=2");
    expect(buildArchiveHref(params, { page: 1 })).toBe("/office/archive?search=anna&outcome=nicht_angetreten");
  });
});
