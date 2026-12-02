import { describe, expect, test } from "vitest";
import {
  buildApplicantListHref,
  parseApplicantListParams,
  type ApplicantListParams,
} from "@/lib/office/applicant-list-params";

describe("parseApplicantListParams", () => {
  test("an empty object falls back to every default", () => {
    expect(parseApplicantListParams({})).toEqual({
      search: null,
      status: null,
      currentStatus: null,
      workflowStatus: null,
      page: 1,
      sortBy: "last_activity",
      sortDir: "desc",
    });
  });

  test("valid values are all passed through", () => {
    expect(
      parseApplicantListParams({
        search: "anna",
        status: "submitted",
        currentStatus: "apprentice",
        workflowStatus: "missing_info_requested",
        page: "3",
        sort: "name",
        dir: "asc",
      }),
    ).toEqual({
      search: "anna",
      status: "submitted",
      currentStatus: "apprentice",
      workflowStatus: ["missing_info_requested"],
      page: 3,
      sortBy: "name",
      sortDir: "asc",
    });
  });

  test("a comma-separated workflowStatus parses into multiple values, deduped", () => {
    expect(
      parseApplicantListParams({ workflowStatus: "missing_info_requested,supplied,missing_info_requested" })
        .workflowStatus,
    ).toEqual(["missing_info_requested", "supplied"]);
  });

  test("an unrecognized workflowStatus falls back to null", () => {
    expect(parseApplicantListParams({ workflowStatus: "not-a-status" }).workflowStatus).toBeNull();
  });

  test("a comma-separated workflowStatus with one unrecognized entry keeps only the valid ones", () => {
    expect(parseApplicantListParams({ workflowStatus: "new,not-a-status" }).workflowStatus).toEqual(["new"]);
  });

  // UX refinement ticket, Change 5: in_review/clarification_required/
  // applicant_corrected/approved were removed from the workflow-status
  // set. A stale bookmarked/shared URL carrying one of these old values
  // must degrade to "no filter", not reach office_list_applicants as an
  // unsupported literal.
  test.each(["in_review", "clarification_required", "applicant_corrected", "approved"])(
    "a removed workflow status (%s) falls back to null",
    (removedStatus) => {
      expect(parseApplicantListParams({ workflowStatus: removedStatus }).workflowStatus).toBeNull();
    },
  );

  test("'exported' is a recognized workflow status", () => {
    expect(parseApplicantListParams({ workflowStatus: "exported" }).workflowStatus).toEqual(["exported"]);
  });

  test("whitespace-only search is treated as absent", () => {
    expect(parseApplicantListParams({ search: "   " }).search).toBeNull();
  });

  test("search is trimmed", () => {
    expect(parseApplicantListParams({ search: "  anna  " }).search).toBe("anna");
  });

  test("an unrecognized status falls back to null (no filter), not the raw string", () => {
    expect(parseApplicantListParams({ status: "not-a-status" }).status).toBeNull();
  });

  test("an unrecognized current_status falls back to null", () => {
    expect(parseApplicantListParams({ currentStatus: "not-a-status" }).currentStatus).toBeNull();
  });

  test.each(["0", "-1", "abc", "1.5", ""])("an invalid page value %s falls back to 1", (page) => {
    expect(parseApplicantListParams({ page }).page).toBe(1);
  });

  test("an unrecognized sort value falls back to the default sort", () => {
    expect(parseApplicantListParams({ sort: "not-a-column" }).sortBy).toBe("last_activity");
  });

  test("an unrecognized sort direction falls back to the default direction", () => {
    expect(parseApplicantListParams({ dir: "sideways" }).sortDir).toBe("desc");
  });

  test("a duplicated query param (array value) uses only the first occurrence", () => {
    expect(parseApplicantListParams({ search: ["first", "second"] }).search).toBe("first");
  });
});

describe("buildApplicantListHref", () => {
  const defaults: ApplicantListParams = {
    search: null,
    status: null,
    currentStatus: null,
    workflowStatus: null,
    page: 1,
    sortBy: "last_activity",
    sortDir: "desc",
  };

  test("all-default params produce the bare route with no query string", () => {
    expect(buildApplicantListHref(defaults, {})).toBe("/office/applicants");
  });

  test("a search override adds only the search param", () => {
    expect(buildApplicantListHref(defaults, { search: "anna" })).toBe("/office/applicants?search=anna");
  });

  test("a single-value workflowStatus override adds only the workflowStatus param", () => {
    expect(buildApplicantListHref(defaults, { workflowStatus: ["missing_info_requested"] })).toBe(
      "/office/applicants?workflowStatus=missing_info_requested",
    );
  });

  test("a multi-value workflowStatus override joins values with a comma (the In Nachreichung KPI card's own case)", () => {
    expect(buildApplicantListHref(defaults, { workflowStatus: ["missing_info_requested", "supplied"] })).toBe(
      "/office/applicants?workflowStatus=missing_info_requested%2Csupplied",
    );
  });

  test("page > 1 is included, page === 1 is omitted", () => {
    expect(buildApplicantListHref(defaults, { page: 2 })).toBe("/office/applicants?page=2");
    expect(buildApplicantListHref({ ...defaults, page: 2 }, { page: 1 })).toBe("/office/applicants");
  });

  test("a non-default sort is included, the default sort is omitted", () => {
    expect(buildApplicantListHref(defaults, { sortBy: "name" })).toBe("/office/applicants?sort=name");
    expect(buildApplicantListHref({ ...defaults, sortBy: "name" }, { sortBy: "last_activity" })).toBe(
      "/office/applicants",
    );
  });

  test("overrides merge onto the current state rather than replacing it", () => {
    const current: ApplicantListParams = { ...defaults, search: "anna", status: "submitted" };
    expect(buildApplicantListHref(current, { page: 2 })).toBe(
      "/office/applicants?search=anna&status=submitted&page=2",
    );
  });

  test("setting a filter back to null removes it from the URL", () => {
    const current: ApplicantListParams = { ...defaults, status: "submitted" };
    expect(buildApplicantListHref(current, { status: null })).toBe("/office/applicants");
  });
});

describe("TASK3 Verlauf view param", () => {
  test("ansicht=verlauf selects the history view and round-trips; default stays out of the URL", async () => {
    const { parseApplicantListParams, buildApplicantListHref } = await import("@/lib/office/applicant-list-params");
    const history = parseApplicantListParams({ ansicht: "verlauf" });
    expect(history.view).toBe("history");
    expect(buildApplicantListHref(history, {})).toBe("/office/applicants?ansicht=verlauf");
    expect(parseApplicantListParams({ ansicht: "bogus" }).view).toBeUndefined();
    expect(buildApplicantListHref(parseApplicantListParams({}), {})).toBe("/office/applicants");
  });
});

describe("operational outcome status filters", () => {
  test("?status=nicht_angetreten / manuell_erledigt select the outcome view and leave the onboarding status empty", () => {
    expect(parseApplicantListParams({ status: "nicht_angetreten" })).toMatchObject({ status: null, view: "nicht_angetreten" });
    expect(parseApplicantListParams({ status: "manuell_erledigt" })).toMatchObject({ status: null, view: "manuell_erledigt" });
  });

  test("the outcome wins over the Verlauf view; Verlauf alone stays history; onboarding statuses are unchanged", () => {
    expect(parseApplicantListParams({ status: "nicht_angetreten", ansicht: "verlauf" }).view).toBe("nicht_angetreten");
    expect(parseApplicantListParams({ ansicht: "verlauf" }).view).toBe("history");
    expect(parseApplicantListParams({ status: "submitted" })).toMatchObject({ status: "submitted" });
    expect(parseApplicantListParams({ status: "submitted" }).view).toBeUndefined();
    expect(parseApplicantListParams({ status: "bogus" })).toMatchObject({ status: null });
    expect(parseApplicantListParams({ status: "bogus" }).view).toBeUndefined();
  });

  test("buildApplicantListHref round-trips an outcome through ?status= and keeps the other filters", () => {
    const parsed = parseApplicantListParams({ status: "manuell_erledigt", search: "anna", currentStatus: "employed" });
    const href = buildApplicantListHref(parsed, {});
    expect(href).toBe("/office/applicants?search=anna&status=manuell_erledigt&currentStatus=employed");
    expect(parseApplicantListParams(Object.fromEntries(new URL(href, "http://x").searchParams))).toMatchObject({ view: "manuell_erledigt", search: "anna" });
    // leaving the outcome
    expect(buildApplicantListHref(parsed, { view: undefined })).toBe("/office/applicants?search=anna&currentStatus=employed");
  });
});
