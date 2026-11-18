import { describe, expect, test } from "vitest";
import {
  buildApplicantDetailHref,
  getApplicantBackLink,
  parseApplicantNavigationContext,
} from "@/lib/office/applicant-navigation";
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
    expect(buildApplicantDetailHref(ID, { source: "dashboard-new", position: 2 })).toBe(
      `/office/applicants/${ID}?from=dashboard-new&pos=2`,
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

  test.each(["dashboard-new", "dashboard-export-ready", "dashboard-exported"] as const)(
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
    ["an absurd dashboard position", { from: "dashboard-new", pos: "100000" }],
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

describe("back-link-only contexts", () => {
  test.each(["updates", "export-history", "invitations", "communication-history", "archive"] as const)(
    "%s round-trips with its page",
    (source) => {
      expect(buildApplicantDetailHref(ID, { source, page: 1 })).toBe(`/office/applicants/${ID}?from=${source}`);
      const href = buildApplicantDetailHref(ID, { source, page: 3 });
      expect(href).toBe(`/office/applicants/${ID}?from=${source}&page=3`);
      expect(parseApplicantNavigationContext(searchParamsOf(href))).toEqual({ source, page: 3 });
    },
  );

  test("a malformed page falls back to page 1 while keeping the origin", () => {
    expect(parseApplicantNavigationContext({ from: "updates", page: "abc" })).toEqual({ source: "updates", page: 1 });
    expect(parseApplicantNavigationContext({ from: "updates", page: "0" })).toEqual({ source: "updates", page: 1 });
  });
});

describe("getApplicantBackLink", () => {
  test("Aktualisierung → /office/updates (keeping its page)", () => {
    expect(getApplicantBackLink({ source: "updates", page: 1 })).toEqual({
      href: "/office/updates",
      label: "Zurück zur Aktualisierung",
    });
    expect(getApplicantBackLink({ source: "updates", page: 2 }).href).toBe("/office/updates?page=2");
  });

  test.each([
    { source: "dashboard-new", position: 0 },
    { source: "dashboard-export-ready", position: 0 },
    { source: "dashboard-exported", position: 0 },
  ] as const)("$source → Dashboard", (context) => {
    expect(getApplicantBackLink(context)).toEqual({ href: "/office", label: "Zurück zum Dashboard" });
  });

  test("Bewerber:innen list → the same list, filters/sort/page preserved", () => {
    const list = parseApplicantListParams({ workflowStatus: "new", sort: "name", dir: "asc", page: "2" });
    expect(getApplicantBackLink({ source: "list", list, position: 1 })).toEqual({
      href: "/office/applicants?workflowStatus=new&page=2&sort=name&dir=asc",
      label: "Zurück zu Bewerber:innen",
    });
  });

  test("other Office tables return to their own page", () => {
    expect(getApplicantBackLink({ source: "export-history", page: 1 }).href).toBe("/office/export-history");
    expect(getApplicantBackLink({ source: "invitations", page: 1 }).href).toBe("/office/invitations");
    expect(getApplicantBackLink({ source: "communication-history", page: 4 }).href).toBe(
      "/office/communication-history?page=4",
    );
  });

  test("no context (direct/bookmarked open) falls back to Bewerber:innen", () => {
    expect(getApplicantBackLink(null)).toEqual({ href: "/office/applicants", label: "Zurück zu Bewerber:innen" });
  });

  test.each(["https://evil.example", "//evil.example", "/office/../x", "javascript:alert(1)"])(
    "an arbitrary return value (%s) in the URL is never used as a destination",
    (value) => {
      for (const raw of [{ from: value }, { from: value, page: "2", pos: "0" }, { from: "updates", next: value, returnTo: value }]) {
        const href = getApplicantBackLink(parseApplicantNavigationContext(raw)).href;
        expect(href).toMatch(/^\/office(\/(applicants|updates)(\?page=\d+)?)?$/);
        expect(href).not.toContain("evil");
      }
    },
  );
});
