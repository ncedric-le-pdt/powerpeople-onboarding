import { describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ rpc: vi.fn() }) }));

import { buildArchiveHref, parseArchiveListParams } from "@/lib/office/archive-service";

describe("archive list params", () => {
  test("defaults, normalization and tampered values", () => {
    expect(parseArchiveListParams({})).toEqual({ search: null, outcome: null, page: 1, view: "archive" });
    expect(parseArchiveListParams({ search: "  anna ", outcome: "manuell_erledigt", page: "3" })).toEqual({
      search: "anna",
      outcome: "manuell_erledigt",
      page: 3,
      view: "archive",
    });
    expect(parseArchiveListParams({ outcome: "DROP", page: "-4", view: "x" })).toEqual({ search: null, outcome: null, page: 1, view: "archive" });
  });

  test("the deletion-review view is selected only by the exact value", () => {
    expect(parseArchiveListParams({ view: "deletion_review" }).view).toBe("deletion_review");
    expect(parseArchiveListParams({ view: "Deletion_Review" }).view).toBe("archive");
    expect(parseArchiveListParams({ view: "delete" }).view).toBe("archive");
    expect(buildArchiveHref({ search: null, outcome: null, page: 2, view: "deletion_review" })).toBe("/office/archive?view=deletion_review&page=2");
  });

  test("the retention view is selected only by the exact value", () => {
    expect(parseArchiveListParams({ view: "retention" }).view).toBe("retention");
    expect(parseArchiveListParams({ view: ["retention", "archive"] }).view).toBe("retention");
    expect(parseArchiveListParams({ view: "Retention" }).view).toBe("archive");
  });

  test("href omits defaults and round-trips", () => {
    expect(buildArchiveHref({ search: null, outcome: null, page: 1, view: "archive" })).toBe("/office/archive");
    const params = { search: "anna", outcome: "nicht_angetreten" as const, page: 2, view: "archive" as const };
    expect(buildArchiveHref(params)).toBe("/office/archive?search=anna&outcome=nicht_angetreten&page=2");
    expect(buildArchiveHref(params, { page: 1 })).toBe("/office/archive?search=anna&outcome=nicht_angetreten");
  });

  test("href keeps the view and the filters when switching the tab", () => {
    const params = { search: "anna", outcome: null, page: 3, view: "archive" as const };
    expect(buildArchiveHref(params, { view: "retention", page: 1 })).toBe("/office/archive?search=anna&view=retention");
    expect(buildArchiveHref({ ...params, view: "retention" }, { page: 2 })).toBe("/office/archive?search=anna&view=retention&page=2");
  });
});
