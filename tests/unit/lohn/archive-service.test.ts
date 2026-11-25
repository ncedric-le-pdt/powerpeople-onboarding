import { beforeEach, describe, expect, test, vi } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const { rpc } = vi.hoisted(() => ({ rpc: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ rpc }) }));

import { getLohnArchiveOverview, getLohnArchivedApplicantDetail, listLohnArchivedApplicants } from "@/lib/lohn/archive-service";
import { findLohnMatches, isLohnFindSource } from "@/lib/lohn/find-sources";

const RAW_ITEM = (id: string, first: string) => ({
  applicant_id: id, first_name: first, last_name: "Z", email: "a@example.invalid", branch: "Mannheim", personalnummer: null,
  operational_outcome: "active", exported: false, exported_at: null, archived_at: "2026-10-10T10:00:00Z",
  lifecycle_stage: "deletion_review", inactivity_days: "50", credited_archive_days: "45", remaining_archive_days: "0",
  archive_source: "manual", retention_review_due_at: "2026-11-09T10:00:00Z", retention_status: "handed_off",
  retention_handed_off_at: null, archive_reason: "Grund", reactivation_count: 0, last_reactivation_type: null,
  days_archived: 45, handoff_status: null, handoff_assessed_at: null, active_holds: 0, open_issues: [], review_status: "none",
  review_history: [],
});

beforeEach(() => {
  rpc.mockReset();
});

describe("Lohn archive service", () => {
  test("lists through the lohn_* RPC with the Lohn user id and no branch", async () => {
    rpc.mockResolvedValue({ data: [{ items: [RAW_ITEM("a", "Anna")], total_count: "1" }], error: null });
    const result = await listLohnArchivedApplicants("lohn-1", { search: "an", outcome: null, page: 2, view: "deletion_review" });
    expect(result).toMatchObject({ totalCount: 1, items: [{ applicantId: "a", lifecycleStage: "deletion_review", inactivityDays: 50 }] });
    const [name, args] = rpc.mock.calls[0];
    expect(name).toBe("lohn_list_archived_applicants");
    expect(args).toEqual({ p_lohn_user_id: "lohn-1", p_search: "an", p_operational_outcome: null, p_page: 2, p_page_size: 25, p_view: "deletion_review" });
    expect(Object.keys(args).some((k) => k.includes("branch"))).toBe(false);
  });

  test("list and overview responses never carry bank or tax data, even if a row contained it", async () => {
    rpc.mockResolvedValue({
      data: [{ items: [{ ...RAW_ITEM("a", "Anna"), iban: "DE89370400440532013000", tax_id: "12345678901", account_holder: "X" }], total_count: "1" }],
      error: null,
    });
    const result = await listLohnArchivedApplicants("lohn-1", { search: null, outcome: null, page: 1, view: "archive" });
    const json = JSON.stringify(result);
    expect(json).not.toContain("DE89370400440532013000");
    expect(json).not.toContain("12345678901");
    expect(Object.keys(result.items[0]).filter((key) => /iban|tax|bank|holder|social/i.test(key))).toEqual([]);
  });

  test("an infrastructure error throws (never an empty-looking list)", async () => {
    rpc.mockResolvedValue({ data: null, error: { code: "42501" } });
    await expect(listLohnArchivedApplicants("x", { search: null, outcome: null, page: 1, view: "archive" })).rejects.toThrow();
    await expect(getLohnArchiveOverview("x")).rejects.toThrow();
  });

  test("overview maps the three counts", async () => {
    rpc.mockResolvedValue({ data: [{ archive_total: "4", retention_total: 2, deletion_review_total: "1" }], error: null });
    expect(await getLohnArchiveOverview("lohn-1")).toEqual({ archiveTotal: 4, retentionTotal: 2, deletionReviewTotal: 1 });
  });

  test("detail: P0002 is not_found; found maps the shared Office detail shape with bank and tax data but never the social-security number", async () => {
    rpc.mockResolvedValueOnce({ data: null, error: { code: "P0002" } });
    expect(await getLohnArchivedApplicantDetail("l", "a")).toEqual({ status: "not_found" });
    rpc.mockResolvedValueOnce({
      data: [{
        archive_item: RAW_ITEM("a", "Anna"),
        detail: { applicant_id: "a", status: "submitted", current_step: 8, last_activity_at: null, created_at: "2026-01-01T00:00:00Z", submitted_at: null, completed_at: null, first_name: "Anna", last_name: "Z", email: "a@example.invalid", weekly_hours: null,
          iban: "DE89370400440532013000", account_holder: "Anna Z", tax_id: "12345678901", tax_id_provided_to_other_employer: true,
          social_security_number: "12 345678 A 123" },
        documents: [],
      }],
      error: null,
    });
    const result = await getLohnArchivedApplicantDetail("l", "a");
    if (result.status !== "found") throw new Error("expected found");
    expect(result.applicant.detail).toMatchObject({
      firstName: "Anna", iban: "DE89370400440532013000", accountHolder: "Anna Z", taxId: "12345678901", taxIdProvidedToOtherEmployer: true,
      socialSecurityNumber: null, lifecycleStage: "deletion_review",
    });
    // even if the database ever returned it, the social-security number is not mapped through
    expect(JSON.stringify(result)).not.toContain("12 345678 A 123");
    // the call carries only the verified Lohn user id and the applicant id: authorization stays in the RPC
    expect(rpc).toHaveBeenLastCalledWith("lohn_get_archived_applicant_detail", { p_lohn_user_id: "l", p_applicant_id: "a" });
    expect(result.applicant.archive.applicantId).toBe("a");
  });

  test("any other detail error throws", async () => {
    rpc.mockResolvedValue({ data: null, error: { code: "42501" } });
    await expect(getLohnArchivedApplicantDetail("l", "a")).rejects.toThrow();
  });
});

describe("Lohn archive find source", () => {
  test("is a known source; matches names in the complete table of the view with the page of the unfiltered table", async () => {
    expect(isLohnFindSource("lohn-archive")).toBe(true);
    const all = Array.from({ length: 30 }, (_, i) => RAW_ITEM(`id${i}`, `Person${i}`));
    rpc.mockImplementation(async (_name: string, args: { p_page: number; p_page_size: number }) => {
      return {
      data: [{ items: all.slice((args.p_page - 1) * args.p_page_size, args.p_page * args.p_page_size), total_count: all.length }],
      error: null,
    };
    });
    const result = await findLohnMatches("lohn-archive", "lohn-1", "Person27", null, { view: "retention" });
    expect(result.matches.map((m) => [m.id, m.page])).toEqual([["id27", 2]]);
    expect(rpc.mock.calls.every((c) => c[1].p_view === "retention" && c[1].p_lohn_user_id === "lohn-1")).toBe(true);
  });
});

describe("no privilege escalation: Lohn cannot reach Office actions", () => {
  function files(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const full = join(dir, name);
      return statSync(full).isDirectory() ? files(full) : /\.(ts|tsx)$/.test(name) ? [full] : [];
    });
  }
  test("no file under app/lohn or lib/lohn imports an Office server action, session or Office archive write function", () => {
    const forbidden = [
      /app\/office\/.*actions/,
      /@\/lib\/office\/session/,
      /\b(archiveApplicant|restoreApplicant|resolveRetentionReview)\b/,
      /office_(archive_applicant|restore_applicant|resolve_retention_review)/,
    ];
    const offenders = [...files("app/lohn"), ...files("lib/lohn")].filter((file) => {
      const text = readFileSync(file, "utf8");
      return forbidden.some((pattern) => pattern.test(text));
    });
    expect(offenders).toEqual([]);
  });
  test("the Lohn archive pages, actions and service call only lohn_* RPCs (three reads, three owned state changes)", () => {
    const text = [...files("app/lohn/(dashboard)/archive"), "lib/lohn/archive-service.ts"].map((f) => readFileSync(f, "utf8")).join("\n");
    const rpcs = [...text.matchAll(/rpc\(\s*"([a-z_0-9]+)"/g)].map((m) => m[1]);
    expect(rpcs.sort()).toEqual([
      "lohn_archive_applicant",
      "lohn_get_archive_overview",
      "lohn_get_archived_applicant_detail",
      "lohn_list_archived_applicants",
      "lohn_resolve_retention_review",
      "lohn_restore_applicant",
    ]);
  });
  test("every archive server action re-verifies the Lohn session and never an Office one", () => {
    const text = readFileSync("app/lohn/(dashboard)/archive/actions.ts", "utf8");
    expect(text).toMatch(/^"use server";/);
    expect(text).toContain("verifyLohnSession");
    expect(text).not.toMatch(/verifyOfficeSession/);
    expect((text.match(/await verifyLohnSession\(\)/g) ?? []).length).toBe(3);
  });
});
