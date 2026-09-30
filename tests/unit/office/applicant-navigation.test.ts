import { describe, expect, test } from "vitest";
import { buildApplicantDetailHref, parseApplicantNavigationContext } from "@/lib/office/applicant-navigation";
import { parseApplicantListParams } from "@/lib/office/applicant-list-params";

const ID = "11111111-1111-1111-1111-111111111111";

function searchParamsOf(href: string): Record<string, string> {
  return Object.fromEntries(new URL(href, "http://localhost").searchParams);
}

describe("buildApplicantDetailHref", () => {
  test("without a context it is the bare detail URL", () => {
    expect(buildApplicantDetailHref(ID, null)).toBe(`/office/applicants/${ID}`);
  });

  test("the unfiltered Bewerber:innen list only adds source and position", () => {
    const list = parseApplicantListParams({});
    expect(buildApplicantDetailHref(ID, { source: "list", list, position: 4 })).toBe(
      `/office/applicants/${ID}?from=list&pos=4`,
    );
  });

  test("a filtered list keeps its filters/sort/page under the list page's own keys", () => {
    const list = parseApplicantListParams({ workflowStatus: "new", sort: "name", dir: "asc", page: "2" });
    expect(buildApplicantDetailHref(ID, { source: "list", list, position: 0 })).toBe(
      `/office/applicants/${ID}?from=list&pos=0&workflowStatus=new&page=2&sort=name&dir=asc`,
    );
  });

  test("a dashboard section carries only its source and position", () => {
    expect(buildApplicantDetailHref(ID, { source: "dashboard-recent", position: 2 })).toBe(
      `/office/applicants/${ID}?from=dashboard-recent&pos=2`,
    );
  });
});

describe("parseApplicantNavigationContext", () => {
  test("round-trips a list context built by buildApplicantDetailHref", () => {
    const list = parseApplicantListParams({
      search: "anna",
      workflowStatus: "missing_info_requested,supplied",
      sort: "created",
      dir: "asc",
      page: "3",
    });
    const href = buildApplicantDetailHref(ID, { source: "list", list, position: 7 });

    expect(parseApplicantNavigationContext(searchParamsOf(href))).toEqual({ source: "list", list, position: 7 });
  });

  test.each(["dashboard-recent", "dashboard-export-ready", "dashboard-exported"] as const)(
    "round-trips the %s dashboard section",
    (source) => {
      const href = buildApplicantDetailHref(ID, { source, position: 3 });
      expect(parseApplicantNavigationContext(searchParamsOf(href))).toEqual({ source, position: 3 });
    },
  );

  test("no `from` means no navigation (search suggestions, export history, bookmarked URLs)", () => {
    expect(parseApplicantNavigationContext({})).toBeNull();
    expect(parseApplicantNavigationContext({ pos: "1", workflowStatus: "new" })).toBeNull();
  });

  test.each([
    ["an unknown source", { from: "everything", pos: "0" }],
    ["a missing position", { from: "list" }],
    ["a negative position", { from: "list", pos: "-1" }],
    ["a non-numeric position", { from: "list", pos: "1abc" }],
    ["a position beyond a list page", { from: "list", pos: "25" }],
    ["an absurd dashboard position", { from: "dashboard-recent", pos: "100000" }],
  ])("%s yields no navigation rather than a guessed one", (_label, raw) => {
    expect(parseApplicantNavigationContext(raw)).toBeNull();
  });

  test("tampered list params degrade through parseApplicantListParams, exactly like on the list page", () => {
    const context = parseApplicantNavigationContext({
      from: "list",
      pos: "0",
      sort: "DROP TABLE",
      page: "-4",
      workflowStatus: "new,bogus",
    });
    expect(context).toEqual({
      source: "list",
      position: 0,
      list: parseApplicantListParams({ workflowStatus: "new" }),
    });
  });
});
