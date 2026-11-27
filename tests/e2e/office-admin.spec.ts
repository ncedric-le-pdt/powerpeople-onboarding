import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Browser, Page, Request } from "@playwright/test";
import type { Pool } from "pg";
import { test, expect } from "../helpers/e2e/fixtures";
import { completeEuApplicantProfile, createSyntheticApplicant, saveValidPersonalData } from "../helpers/applicant-fixtures";
import { expectRpcSuccess } from "../helpers/rpc";
import { deleteTestOfficeUser, ensureTestOfficeUser, generateSyntheticOfficeEmail } from "../helpers/office-fixtures";
import { ensureTestAdminUser, setOfficeUserActive } from "../helpers/admin-fixtures";
import { createTestDatabasePool, createTestServiceRoleClient } from "../helpers/database";
import type { TestApplicantTracker } from "../helpers/test-data";
import type { Branch } from "@/lib/data/branches";

// ADM-01: the Administrator in the shared Office portal. Mandatory branch selection, isolation of the selected
// branch, the Administrator-only document actions (including a replayed server action), stale and parallel
// tabs, sign-out and deactivation.

const PASSWORD = "Admin-E2E-Password-1!";
const adminEmail = generateSyntheticOfficeEmail();
const secondAdminEmail = generateSyntheticOfficeEmail();
const officeEmail = generateSyntheticOfficeEmail();
const BRANCH_COOKIE = "pp-office-admin-branch";

let adminId: string;
let officeId: string;

test.describe("Office Administrator", () => {
  test.describe.configure({ mode: "serial" });

  test.beforeAll(async () => {
    const client = createTestServiceRoleClient();
    const pool = createTestDatabasePool();
    try {
      adminId = (await ensureTestAdminUser(client, pool, { email: adminEmail, password: PASSWORD })).userId;
      await ensureTestAdminUser(client, pool, { email: secondAdminEmail, password: PASSWORD });
      officeId = (await ensureTestOfficeUser(client, { email: officeEmail, password: PASSWORD, branch: "Mannheim" })).userId;
    } finally {
      await pool.end();
    }
  });

  test.afterAll(async () => {
    const client = createTestServiceRoleClient();
    for (const email of [adminEmail, secondAdminEmail, officeEmail]) await deleteTestOfficeUser(client, email);
  });

  async function submittedApplicant(client: SupabaseClient, pool: Pool, tracker: TestApplicantTracker, branch: Branch) {
    const marker = `e2eadm${randomUUID().slice(0, 8)}`;
    const { applicantId } = await createSyntheticApplicant(client, { email: `${marker}@example.invalid` });
    tracker.track(applicantId);
    await completeEuApplicantProfile(client, applicantId, { employmentV2: true });
    expectRpcSuccess(await saveValidPersonalData(client, applicantId, { firstName: marker, lastName: branch }));
    expectRpcSuccess(
      await client.rpc("submit_applicant_onboarding", {
        p_applicant_id: applicantId,
        p_information_correct: true,
        p_privacy_notice_acknowledged: true,
        p_document_authenticity_confirmed: true,
        p_privacy_notice_version: "test-v1",
      }),
    );
    await pool.query("update public.applicant_profiles set branch = $2 where applicant_id = $1", [applicantId, branch]);
    // A second outstanding document, so that one can be marked "Erledigt" and another "Nicht erforderlich".
    await pool.query(
      `insert into public.applicant_document_requirements (applicant_id, document_type, is_required)
       values ($1, 'school_certificate', true)
       on conflict (applicant_id, document_type) do update set is_required = true`,
      [applicantId],
    );
    await pool.query(
      `insert into public.applicant_document_reminders
         (applicant_id, reminder_type, status, recipient_email, missing_document_types, sent_at)
       values ($1, 'office_missing_documents_request', 'sent', 'x@example.invalid', array['school_certificate'], now())`,
      [applicantId],
    );
    return { applicantId, marker };
  }

  async function resolutions(pool: Pool, applicantId: string) {
    const { rows } = await pool.query(
      `select (select count(*)::int from public.applicant_document_requirement_completions where applicant_id = $1) as completions,
              (select count(*)::int from public.applicant_document_requirement_waivers where applicant_id = $1) as waivers`,
      [applicantId],
    );
    return rows[0] as { completions: number; waivers: number };
  }

  async function signIn(page: Page, email: string): Promise<void> {
    await page.goto("/office/login");
    await page.getByLabel("E-Mail-Adresse").fill(email);
    await page.getByLabel("Passwort").fill(PASSWORD);
    await page.getByRole("button", { name: "Anmelden" }).click();
  }

  async function signInAdmin(page: Page, branch: Branch, email = adminEmail): Promise<void> {
    await signIn(page, email);
    await expect(page).toHaveURL(/\/office\/select-branch$/, { timeout: 15_000 });
    await page.getByRole("button", { name: branch, exact: true }).click();
    await expect(page).toHaveURL(/\/office$/, { timeout: 15_000 });
    await expect(page.getByTestId("branch-selector")).toHaveValue(branch);
  }

  /**
   * A request made by the page itself, so the browser attaches its own cookies exactly as in real use. (The
   * out-of-page request client does not send a Secure cookie over the local http origin.)
   */
  async function fetchInPage(page: Page, url: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
    return page.evaluate(
      async ([target, options]) => {
        const response = await fetch(target as string, options as RequestInit);
        return { status: response.status, text: await response.text() };
      },
      [url, init] as const,
    );
  }

  /**
   * Another branch's export is refused without a file. The status is 500, not a tidy 4xx: the workflow lookup
   * throws on "not found" (behaviour that predates ADM-01).
   */
  async function expectExportRefused(page: Page, applicantId: string): Promise<void> {
    const response = await fetchInPage(page, `/office/applicants/${applicantId}/export`, { method: "POST" });
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.text.startsWith("PK")).toBe(false);
  }

  async function newPage(browser: Browser): Promise<Page> {
    return (await browser.newContext()).newPage();
  }

  const row = (page: Page, applicantId: string) => page.locator(`li[data-record-id="${applicantId}"]`);
  const completeButtons = (page: Page, applicantId: string) =>
    row(page, applicantId).getByRole("button", { name: /als erledigt markieren/ });
  const notRequiredButtons = (page: Page, applicantId: string) =>
    row(page, applicantId).getByRole("button", { name: /als nicht erforderlich markieren/ });

  async function confirmComplete(page: Page, applicantId: string): Promise<void> {
    await completeButtons(page, applicantId).first().click();
    await row(page, applicantId).getByRole("button", { name: "Bestätigen" }).click();
  }

  test("no data before a branch is chosen; afterwards only that branch, on pages, search, export and by URL", async ({
    page,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const mannheim = await submittedApplicant(serviceClient, dbPool, tracker, "Mannheim");
    const berlin = await submittedApplicant(serviceClient, dbPool, tracker, "Berlin");

    await signIn(page, adminEmail);
    await expect(page).toHaveURL(/\/office\/select-branch$/, { timeout: 15_000 });
    for (const path of ["/office", "/office/applicants", `/office/applicants/${berlin.applicantId}`, "/office/updates"]) {
      await page.goto(path);
      await expect(page).toHaveURL(/\/office\/select-branch$/);
    }
    expect((await fetchInPage(page, `/api/office/find?source=updates&term=${berlin.marker}`)).status).toBe(401);
    expect((await fetchInPage(page, `/office/applicants/${berlin.applicantId}/export`, { method: "POST" })).status).toBe(401);

    await page.getByRole("button", { name: "Berlin", exact: true }).click();
    await expect(page).toHaveURL(/\/office$/, { timeout: 15_000 });

    for (const [selected, own, foreign] of [
      ["Berlin", berlin, mannheim],
      ["Mannheim", mannheim, berlin],
    ] as const) {
      if ((await page.getByTestId("branch-selector").inputValue()) !== selected) {
        await page.getByTestId("branch-selector").selectOption(selected);
        await expect(page).toHaveURL(/\/office$/, { timeout: 15_000 });
        await expect(page.getByTestId("branch-selector")).toHaveValue(selected);
      }
      await page.goto("/office/updates");
      await expect(row(page, own.applicantId)).toBeVisible();
      await expect(row(page, foreign.applicantId)).toHaveCount(0);

      await page.goto(`/office/applicants?search=${own.marker}`);
      await expect(page.getByRole("main").getByText(own.marker).first()).toBeVisible();
      await page.goto(`/office/applicants?search=${foreign.marker}`);
      await expect(page.getByRole("main").getByText(`${foreign.marker} `)).toHaveCount(0);

      for (const [applicant, expected] of [
        [own, 1],
        [foreign, 0],
      ] as const) {
        const response = await fetchInPage(page, `/api/office/find?source=updates&term=${applicant.marker}`);
        expect(response.status).toBe(200);
        expect((JSON.parse(response.text) as { matches: unknown[] }).matches).toHaveLength(expected);
      }

      await page.goto(`/office/applicants/${foreign.applicantId}`);
      await expect(page.getByRole("main").getByText(foreign.marker)).toHaveCount(0);
      await expectExportRefused(page, foreign.applicantId);
      await page.goto("/office");
    }
  });

  test("the Administrator resolves documents; an Office user sees no buttons and a replayed action writes nothing", async ({
    browser,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const { applicantId } = await submittedApplicant(serviceClient, dbPool, tracker, "Mannheim");
    const admin = await newPage(browser);
    const office = await newPage(browser);
    await signInAdmin(admin, "Mannheim");
    await signIn(office, officeEmail);
    await expect(office).toHaveURL(/\/office$/, { timeout: 15_000 });
    await expect(office.getByTestId("branch-badge")).toHaveText("Mannheim");
    await expect(office.getByTestId("branch-selector")).toHaveCount(0);

    await office.goto("/office/updates");
    await expect(row(office, applicantId)).toBeVisible();
    await expect(completeButtons(office, applicantId)).toHaveCount(0);
    await expect(notRequiredButtons(office, applicantId)).toHaveCount(0);
    await office.goto(`/office/applicants/${applicantId}`);
    await expect(office.getByRole("heading", { name: "Dokumente" })).toBeVisible();
    await expect(office.getByRole("button", { name: /nicht erforderlich/i })).toHaveCount(0);
    await office.goto("/office/select-branch");
    await expect(office).toHaveURL(/\/office$/);

    // Capture the Administrator's real server-action request without letting it run.
    await admin.goto("/office/updates");
    let captured: Request | null = null;
    await admin.route("**/office/updates**", async (route) => {
      if (route.request().method() === "POST" && route.request().headers()["next-action"]) {
        captured = route.request();
        await route.abort();
        return;
      }
      await route.continue();
    });
    await confirmComplete(admin, applicantId);
    await expect.poll(() => captured !== null).toBe(true);
    await admin.unroute("**/office/updates**");
    expect(await resolutions(dbPool, applicantId)).toEqual({ completions: 0, waivers: 0 });

    const request = captured! as Request;
    // Only the headers a page may set itself; cookies, origin and referer come from the replaying browser.
    const headers = Object.fromEntries(
      Object.entries(request.headers()).filter(([name]) =>
        ["accept", "content-type", "next-action", "next-router-state-tree", "next-url"].includes(name),
      ),
    );
    const replay = (as: Page) =>
      fetchInPage(as, request.url(), { method: "POST", headers, body: request.postData()! });

    // With the Office session (the browser context supplies its own cookies): refused, nothing written.
    const refused = await replay(office);
    expect(refused.text).toContain("Administratoren vorbehalten");
    expect(await resolutions(dbPool, applicantId)).toEqual({ completions: 0, waivers: 0 });

    // Positive control: the identical request with the Administrator session does write.
    await replay(admin);
    await expect.poll(async () => (await resolutions(dbPool, applicantId)).completions).toBe(1);

    await admin.goto("/office/updates");
    await notRequiredButtons(admin, applicantId).first().click();
    await row(admin, applicantId).getByTestId("not-required-confirmation").getByRole("button").first().click();
    await expect.poll(async () => (await resolutions(dbPool, applicantId)).waivers).toBe(1);

    const actors = await dbPool.query(
      `select completed_by as actor from public.applicant_document_requirement_completions where applicant_id = $1
       union all select waived_by from public.applicant_document_requirement_waivers where applicant_id = $1`,
      [applicantId],
    );
    expect(actors.rows).toEqual([{ actor: adminId }, { actor: adminId }]);
    const snapshots = await dbPool.query(
      `select actor_role, actor_name, branch::text as branch from public.applicant_document_requirement_completions where applicant_id = $1
       union all select actor_role, actor_name, branch::text from public.applicant_document_requirement_waivers where applicant_id = $1`,
      [applicantId],
    );
    const snapshot = { actor_role: "admin", actor_name: "Test Administrator", branch: "Mannheim" };
    expect(snapshots.rows).toEqual([snapshot, snapshot]);

    await admin.context().close();
    await office.context().close();
  });

  test("a forged selection cookie gives an Office user no other branch", async ({ page, context, serviceClient, dbPool, tracker }) => {
    const mannheim = await submittedApplicant(serviceClient, dbPool, tracker, "Mannheim");
    const berlin = await submittedApplicant(serviceClient, dbPool, tracker, "Berlin");
    await signIn(page, officeEmail);
    await expect(page).toHaveURL(/\/office$/, { timeout: 15_000 });
    await context.addCookies([{ name: BRANCH_COOKIE, value: `${officeId}:Berlin`, url: page.url() }]);

    await page.goto("/office/updates");
    await expect(page.getByTestId("branch-badge")).toHaveText("Mannheim");
    await expect(row(page, mannheim.applicantId)).toBeVisible();
    await expect(row(page, berlin.applicantId)).toHaveCount(0);
    await expectExportRefused(page, berlin.applicantId);
  });

  test("a form opened before a branch switch cannot change anything", async ({ context, serviceClient, dbPool, tracker }) => {
    const { applicantId } = await submittedApplicant(serviceClient, dbPool, tracker, "Mannheim");
    // No cross-tab reload for the stale tab: the server alone has to hold.
    const stale = await context.newPage();
    await stale.addInitScript(() => {
      Reflect.deleteProperty(window, "BroadcastChannel");
    });
    await signInAdmin(stale, "Mannheim");
    await stale.goto("/office/updates");
    await completeButtons(stale, applicantId).first().click();

    const other = await context.newPage();
    await other.goto("/office");
    await other.getByTestId("branch-selector").selectOption("Berlin");
    await expect(other.getByTestId("branch-selector")).toHaveValue("Berlin");

    await row(stale, applicantId).getByRole("button", { name: "Bestätigen" }).click();
    await expect(row(stale, applicantId).getByRole("alert")).toBeVisible();
    expect(await resolutions(dbPool, applicantId)).toEqual({ completions: 0, waivers: 0 });
  });

  test("other tabs follow a branch switch", async ({ context }) => {
    const first = await context.newPage();
    await signInAdmin(first, "Mannheim");
    await first.goto("/office/updates");
    const second = await context.newPage();
    await second.goto("/office");
    await second.getByTestId("branch-selector").selectOption("Stuttgart");

    await expect(first).toHaveURL(/\/office$/, { timeout: 15_000 });
    await expect(first.getByTestId("branch-selector")).toHaveValue("Stuttgart");
  });

  test("sign-out clears the branch, and it never carries over to another account", async ({ page, context }) => {
    await signInAdmin(page, "Frankfurt");
    await page.goto("/office/applicants");
    await expect(page.getByTestId("branch-selector")).toHaveValue("Frankfurt");
    const selection = (await context.cookies()).find((cookie) => cookie.name === BRANCH_COOKIE)!;
    expect(selection).toMatchObject({ httpOnly: true, sameSite: "Lax", path: "/" });

    await page.getByRole("button", { name: "Abmelden" }).click();
    await expect(page).toHaveURL(/\/office\/login$/);
    expect((await context.cookies()).some((cookie) => cookie.name === BRANCH_COOKIE)).toBe(false);

    // Even a restored copy of the old cookie is ignored for the other account.
    await signIn(page, secondAdminEmail);
    await expect(page).toHaveURL(/\/office\/select-branch$/, { timeout: 15_000 });
    await context.addCookies([selection]);
    await page.goto("/office");
    await expect(page).toHaveURL(/\/office\/select-branch$/);
  });

  test("deactivation ends access for an open session and blocks the next sign-in", async ({
    browser,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const { applicantId } = await submittedApplicant(serviceClient, dbPool, tracker, "Mannheim");
    const admin = await newPage(browser);
    await signInAdmin(admin, "Mannheim");
    await admin.goto("/office/updates");
    await completeButtons(admin, applicantId).first().click();

    try {
      await setOfficeUserActive(dbPool, adminId, false);

      await row(admin, applicantId).getByRole("button", { name: "Bestätigen" }).click();
      await expect(row(admin, applicantId).getByRole("alert")).toBeVisible().catch(async () => {
        await expect(admin).toHaveURL(/\/office\/login$/);
      });
      expect(await resolutions(dbPool, applicantId)).toEqual({ completions: 0, waivers: 0 });
      expect((await fetchInPage(admin, "/api/office/find?source=updates&term=x")).status).toBe(401);
      await admin.goto("/office/updates");
      await expect(admin).toHaveURL(/\/office\/login$/);

      await signIn(admin, adminEmail);
      await expect(admin.getByRole("alert").filter({ hasText: "E-Mail-Adresse oder Passwort ist falsch." })).toBeVisible();
      await expect(admin).toHaveURL(/\/office\/login$/);
    } finally {
      await setOfficeUserActive(dbPool, adminId, true);
      await admin.context().close();
    }
  });
});
