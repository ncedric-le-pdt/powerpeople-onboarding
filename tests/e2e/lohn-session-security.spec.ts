import { combineChunks, createChunks, stringFromBase64URL, stringToBase64URL } from "@supabase/ssr";
import type { BrowserContext, Page, Request } from "@playwright/test";
import { test, expect } from "../helpers/e2e/fixtures";
import { ensureTestAdminUser } from "../helpers/admin-fixtures";
import {
  deleteTestOfficeUser,
  ensureTestOfficeUser,
  generateSyntheticOfficeEmail,
  resolveTestOfficeUserId,
} from "../helpers/office-fixtures";
import {
  createExportedApplicantForTest,
  deleteTestLohnUser,
  ensureTestLohnUser,
  generateSyntheticLohnEmail,
} from "../helpers/lohn-fixtures";

// SEC-01-HF. The Lohn session cookie also carries a copy of the user object, which the browser can edit. Nothing may
// be decided from that copy: identity comes from the Auth server, membership and branch from lohn_users. Every Lohn
// page, route and server action is exercised with edited, foreign and invented cookies against the production build.

const OFFICE_EMAIL = process.env.TEST_OFFICE_EMAIL!;
const PASSWORD = "Lohn-Session-E2E-1!";
const COOKIE = "sb-lohn-auth-token";
const BASE64_PREFIX = "base64-";

const ownerEmail = generateSyntheticLohnEmail();
const otherBranchEmail = generateSyntheticLohnEmail();
const officeOnlyEmail = generateSyntheticOfficeEmail();
const adminEmail = generateSyntheticOfficeEmail();

type StoredSession = { access_token: string; refresh_token: string; user: { id: string } & Record<string, unknown> };

/** Signs in through the real Lohn form, or the Office form for accounts that only exist there. */
async function signIn(context: BrowserContext, portal: "office" | "lohn", email: string): Promise<Page> {
  const page = await context.newPage();
  await page.goto(`/${portal}/login`);
  await page.getByLabel("E-Mail-Adresse").fill(email);
  await page.getByLabel("Passwort").fill(PASSWORD);
  await page.getByRole("button", { name: "Anmelden" }).click();
  await expect(page).not.toHaveURL(new RegExp(`/${portal}/login$`), { timeout: 15_000 });
  return page;
}

async function readSession(context: BrowserContext, name: string): Promise<StoredSession> {
  const jar = await context.cookies();
  const value = await combineChunks(name, (chunk) => jar.find((c) => c.name === chunk)?.value ?? null);
  if (!value?.startsWith(BASE64_PREFIX)) throw new Error(`no readable ${name} cookie`);
  return JSON.parse(stringFromBase64URL(value.slice(BASE64_PREFIX.length))) as StoredSession;
}

/** Writes a session into the Lohn cookie exactly the way the SSR library stores it. */
async function writeLohnSession(context: BrowserContext, baseURL: string, session: unknown): Promise<void> {
  await context.clearCookies({ name: new RegExp(`^${COOKIE}`) });
  const chunks = createChunks(COOKIE, BASE64_PREFIX + stringToBase64URL(JSON.stringify(session)));
  await context.addCookies(chunks.map(({ name, value }) => ({ name, value, url: baseURL })));
}

/** The attack: a real session of one account, with the editable user id replaced. */
async function impersonate(context: BrowserContext, baseURL: string, from: string, userId: string): Promise<void> {
  const session = await readSession(context, from);
  await writeLohnSession(context, baseURL, { ...session, user: { ...session.user, id: userId } });
}

/** A captured request's headers without the ones the replaying context must supply itself. */
const forwardable = (headers: Record<string, string>) =>
  Object.fromEntries(Object.entries(headers).filter(([name]) => !["cookie", "content-length"].includes(name) && !name.startsWith(":")));

test.describe("Lohn session authorization cannot be steered from the cookie", () => {
  test.describe.configure({ mode: "serial" });

  let ownerId: string;

  test.beforeAll(async ({ serviceClient, dbPool }) => {
    ownerId = (await ensureTestLohnUser(serviceClient, { email: ownerEmail, password: PASSWORD })).userId;
    await ensureTestLohnUser(serviceClient, { email: otherBranchEmail, password: PASSWORD, branch: "Hannover" });
    await ensureTestOfficeUser(serviceClient, { email: officeOnlyEmail, password: PASSWORD });
    await ensureTestAdminUser(serviceClient, dbPool, { email: adminEmail, password: PASSWORD });
  });

  test.afterEach(async ({ dbPool, tracker }) => {
    const applicantIds = tracker.getTrackedApplicantIds();
    if (applicantIds.length === 0) return;
    await dbPool.query(
      `delete from public.applicant_zvoove_document_exports
        where applicant_document_id in (select id from public.applicant_documents where applicant_id = any($1::uuid[]))`,
      [applicantIds],
    );
  });

  test.afterAll(async ({ serviceClient }) => {
    await deleteTestLohnUser(serviceClient, ownerEmail);
    await deleteTestLohnUser(serviceClient, otherBranchEmail);
    await deleteTestOfficeUser(serviceClient, officeOnlyEmail);
    await deleteTestOfficeUser(serviceClient, adminEmail);
  });

  test("own branch works; other branch, edited, foreign and invented sessions get nothing", async ({
    browser,
    baseURL,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const officeUserId = await resolveTestOfficeUserId(serviceClient, OFFICE_EMAIL);
    const open = await createExportedApplicantForTest(serviceClient, tracker, officeUserId);
    const done = await createExportedApplicantForTest(serviceClient, tracker, officeUserId);
    const archived = await createExportedApplicantForTest(serviceClient, tracker, officeUserId);
    // Two values nobody else has. The first name marks "this response contains the applicant"; the surname is only
    // ever the search term, so a page echoing the search box back does not count as a disclosure.
    const stamp = Date.now();
    const marker = `Zielperson${stamp}`;
    const term = `Suchname${stamp}`;
    for (const applicant of [open, done, archived]) {
      await dbPool.query("update public.applicant_profiles set first_name = $2, last_name = $3 where applicant_id = $1", [
        applicant.applicantId,
        marker,
        term,
      ]);
    }
    // "Erledigt" needs every exported document checked first.
    for (const documentId of Object.values(done.documents)) {
      const checked = await serviceClient.rpc("lohn_check_document", {
        p_lohn_user_id: ownerId,
        p_applicant_id: done.applicantId,
        p_document_id: documentId,
      });
      expect(checked.error).toBeNull();
    }
    for (const [name, args] of [
      ["lohn_complete_applicant_review", { p_applicant_id: done.applicantId, p_acknowledged_document_ids: Object.values(done.documents) }],
      ["lohn_archive_applicant", { p_applicant_id: archived.applicantId, p_reason: "SEC-01-HF Test" }],
    ] as const) {
      const result = await serviceClient.rpc(name, { p_lohn_user_id: ownerId, ...args });
      expect(result.error).toBeNull();
    }

    const find = (source: string) => `/api/lohn/find?source=${source}&term=${term}`;
    // Every one of these shows the target to its own branch.
    const dataPaths = [
      `/lohn?search=${term}`,
      `/lohn/exported?search=${term}`,
      `/lohn/completed?search=${term}`,
      `/lohn/applicants/${open.applicantId}`,
      `/lohn/archive?search=${term}`,
      `/lohn/archive/${archived.applicantId}`,
      `/lohn/belehrungen/${open.applicantId}`,
      find("lohn-exported"),
      find("lohn-archive"),
    ];
    const fileRoutes = [
      `/lohn/applicants/${open.applicantId}/receipt`,
      `/lohn/applicants/${open.applicantId}/belehrung-completion`,
    ];
    const apiRoutes = [find("lohn-dashboard"), find("lohn-exported"), find("lohn-archive"), ...fileRoutes];
    const allPaths = [
      ...dataPaths,
      "/lohn",
      `/lohn/recent?search=${term}`,
      "/lohn/belehrungen",
      "/lohn/belehrungen?view=einladungen",
      find("lohn-dashboard"),
      ...fileRoutes,
    ];

    /** Requests every path as a document and as a server component payload, without following redirects. */
    async function sweep(context: BrowserContext, paths: string[]) {
      const results: { path: string; rsc: boolean; status: number; leaked: boolean }[] = [];
      for (const path of paths) {
        for (const rsc of [false, true]) {
          const headers: Record<string, string> = rsc ? { RSC: "1" } : {};
          let response = await context.request.get(path, { maxRedirects: 0, headers });
          // Next 16.4 answers a server component request without its `_rsc` hash with a 307 to the same URL plus the
          // hash (the browser's own navigations always send it). Follow only that redirect; any other (a sign-in
          // redirect, for instance) is the response under test.
          const location = response.headers().location;
          if (rsc && response.status() === 307 && location) {
            const target = new URL(location, response.url());
            if (target.pathname === new URL(path, response.url()).pathname && target.searchParams.has("_rsc")) {
              response = await context.request.get(target.pathname + target.search, { maxRedirects: 0, headers });
            }
          }
          const body = await response.text();
          // A find response lists matching rows by id, so any match is a disclosure.
          const leaked = path.startsWith("/api/") ? /"total":\s*[1-9]/.test(body) : body.includes(marker);
          results.push({ path, rsc, status: response.status(), leaked });
        }
      }
      return results;
    }
    const expectNothing = async (context: BrowserContext) => {
      expect((await sweep(context, allPaths)).filter((r) => r.leaked)).toEqual([]);
    };
    /** Signed in at the Auth server, but not as this cookie claims or not a Lohn user: every route says 401. */
    const expectRefused = async (context: BrowserContext) => {
      await expectNothing(context);
      expect((await sweep(context, apiRoutes)).filter((r) => r.status !== 401)).toEqual([]);
    };

    // Control: the owning branch reads its applicant on every data path, and the file routes accept the session.
    const owner = await browser.newContext();
    const ownerPage = await signIn(owner, "lohn", ownerEmail);
    const own = await sweep(owner, dataPaths);
    expect(own.filter((r) => !r.leaked || r.status !== 200)).toEqual([]);
    expect((await sweep(owner, fileRoutes)).filter((r) => r.status === 401 || r.status >= 500)).toEqual([]);

    // The request of an in-application navigation: it asks for the page without re-rendering the layout.
    await ownerPage.goto(`/lohn/exported?search=${term}`);
    await ownerPage.waitForLoadState("networkidle");
    const navigation = ownerPage.waitForRequest((r) => {
      const headers = r.headers();
      return r.url().includes(`/lohn/applicants/${open.applicantId}`) && headers.rsc === "1" && !headers["next-router-prefetch"] && !headers["next-router-segment-prefetch"];
    });
    await ownerPage.locator(`a[href="/lohn/applicants/${open.applicantId}"]`).click();
    const pageOnly = await navigation;
    const navigate = async (context: BrowserContext) => {
      const response = await context.request.get(pageOnly.url(), { headers: forwardable(pageOnly.headers()), maxRedirects: 0 });
      return (await response.text()).includes(marker);
    };
    expect(await navigate(owner)).toBe(true);

    // Another branch, honest cookie: signed in, but never this applicant.
    const other = await browser.newContext();
    await signIn(other, "lohn", otherBranchEmail);
    await expectNothing(other);
    expect(await navigate(other)).toBe(false);
    expect((await sweep(other, allPaths)).filter((r) => r.status >= 500)).toEqual([]);
    expect((await other.request.get(`/lohn/applicants/${open.applicantId}`)).status()).toBe(404);
    expect((await other.request.get(find("lohn-exported"))).status()).toBe(200);

    // Another branch, edited to carry the owner's user id: the whole session is refused.
    await impersonate(other, baseURL!, COOKIE, ownerId);
    await expectRefused(other);
    expect(await navigate(other)).toBe(false);
    const bounced = await other.newPage();
    await bounced.goto("/lohn");
    await expect(bounced).toHaveURL(/\/lohn\/login$/);

    // Office-only account and Administrator without a lohn_users row, their token moved into the Lohn cookie.
    for (const email of [officeOnlyEmail, adminEmail]) {
      const context = await browser.newContext();
      await signIn(context, "office", email);
      const office = await readSession(context, "sb-office-auth-token");
      await writeLohnSession(context, baseURL!, office);
      await expectRefused(context);
      expect(await navigate(context)).toBe(false);

      await impersonate(context, baseURL!, "sb-office-auth-token", ownerId);
      await expectRefused(context);
      expect(await navigate(context)).toBe(false);
      await context.close();
    }

    // No session at all, an entirely invented one, and a real one whose token signature was altered.
    const nobody = await browser.newContext();
    await expectNothing(nobody);
    const invented = {
      access_token: "x.y.z",
      refresh_token: "invented",
      token_type: "bearer",
      expires_in: 3600,
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      user: { id: ownerId },
    };
    await writeLohnSession(nobody, baseURL!, invented);
    await expectNothing(nobody);

    const genuine = await readSession(owner, COOKIE);
    const [header, payload] = genuine.access_token.split(".");
    await writeLohnSession(nobody, baseURL!, { ...genuine, access_token: `${header}.${payload}.AAAA` });
    await expectNothing(nobody);
    await nobody.close();

    // The owner's session is still intact after all of the above.
    expect((await sweep(owner, [`/lohn/applicants/${open.applicantId}`])).every((r) => r.leaked)).toBe(true);
    expect(await navigate(owner)).toBe(true);
    await owner.close();
    await other.close();
  });

  test("server actions: the owner's own request works, replayed with any other session it is refused", async ({
    browser,
    baseURL,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const officeUserId = await resolveTestOfficeUserId(serviceClient, OFFICE_EMAIL);
    const applicant = await createExportedApplicantForTest(serviceClient, tracker, officeUserId);
    const checks = async () =>
      (await dbPool.query("select count(*)::int as n from public.lohn_document_checks where applicant_id = $1", [applicant.applicantId]))
        .rows[0].n as number;

    const owner = await browser.newContext();
    const page = await signIn(owner, "lohn", ownerEmail);
    const open = async () => {
      await page.goto(`/lohn/applicants/${applicant.applicantId}`);
      await page.waitForLoadState("networkidle");
    };
    await open();
    const sent = page.waitForRequest((r) => r.method() === "POST" && "next-action" in r.headers());
    await page.getByRole("button", { name: "Als geprüft markieren" }).first().click();
    const action = await sent;
    await expect.poll(checks).toBe(1);

    // The same request for the next document, held back by the test so it changes nothing yet.
    await open();
    let hold: (request: Request) => void;
    const held = new Promise<Request>((resolve) => (hold = resolve));
    await page.route(`**/lohn/applicants/${applicant.applicantId}`, async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      await route.abort();
      hold(route.request());
    });
    // dispatchEvent from here on: only the request matters, and on the narrow viewport Playwright reports the
    // re-rendered card list as covering the button.
    await page.getByRole("button", { name: "Als geprüft markieren" }).first().dispatchEvent("click");
    const next = await held;
    expect(next.url()).toBe(action.url());
    await page.unrouteAll({ behavior: "wait" });
    expect(await checks()).toBe(1);

    const replay = async (context: BrowserContext) => {
      const response = await context.request.post(next.url(), {
        headers: forwardable(next.headers()),
        data: next.postData()!,
        maxRedirects: 0,
      });
      return response.text();
    };

    const other = await browser.newContext();
    await signIn(other, "lohn", otherBranchEmail);
    await replay(other);
    await impersonate(other, baseURL!, COOKIE, ownerId);
    await replay(other);

    for (const email of [officeOnlyEmail, adminEmail]) {
      const context = await browser.newContext();
      await signIn(context, "office", email);
      await impersonate(context, baseURL!, "sb-office-auth-token", ownerId);
      await replay(context);
      await context.close();
    }
    const nobody = await browser.newContext();
    await replay(nobody);
    expect(await checks()).toBe(1);

    // Control: the identical replay with the owner's own session does go through.
    await replay(owner);
    await expect.poll(checks).toBe(2);

    // The owner's own open page stops working once its cookie is edited.
    await open();
    await impersonate(owner, baseURL!, COOKIE, officeUserId);
    await page.getByRole("button", { name: "Öffnen" }).last().dispatchEvent("click");
    await expect(page.getByText("Bitte melden Sie sich erneut an.", { exact: false })).toBeVisible();

    await owner.close();
    await other.close();
    await nobody.close();
  });
});
