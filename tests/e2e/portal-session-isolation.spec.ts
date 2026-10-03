import type { Page } from "@playwright/test";
import { test, expect } from "../helpers/e2e/fixtures";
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

// Office and Lohn must stay signed in at the same time in ONE browser
// profile. Every test here therefore uses a single Playwright browser
// context (shared cookie jar) with one page per portal — separate contexts
// would hide exactly the cookie collision this spec guards against.
//
// Dedicated accounts, not the suite's shared Office user: signing out ends
// that account's sessions globally, which must never hit other specs.

const PASSWORD = "Isolation-E2E-Password-1!";
const officeEmail = generateSyntheticOfficeEmail();
const lohnEmail = generateSyntheticLohnEmail();
const hannoverLohnEmail = generateSyntheticLohnEmail();
const officeOnlyEmail = generateSyntheticOfficeEmail();

async function signIn(page: Page, portal: "office" | "lohn", email: string): Promise<void> {
  await page.goto(`/${portal}/login`);
  await page.getByLabel("E-Mail-Adresse").fill(email);
  await page.getByLabel("Passwort").fill(PASSWORD);
  await page.getByRole("button", { name: "Anmelden" }).click();
  await expect(page).toHaveURL(new RegExp(`/${portal}$`), { timeout: 15_000 });
}

async function expectOfficeDashboard(page: Page): Promise<void> {
  await expect(page.getByRole("heading", { name: "Office Dashboard" })).toBeVisible();
}

async function expectLohnDashboard(page: Page): Promise<void> {
  await expect(page.getByRole("heading", { name: "Lohn Dashboard" })).toBeVisible();
}

async function expectOfficeLogin(page: Page): Promise<void> {
  await expect(page).toHaveURL(/\/office\/login$/);
  await expect(page.getByRole("heading", { name: "Office Anmeldung" })).toBeVisible();
}

async function expectLohnLogin(page: Page): Promise<void> {
  await expect(page).toHaveURL(/\/lohn\/login$/);
  await expect(page.getByRole("heading", { name: "Lohn Anmeldung" })).toBeVisible();
}

// In-app (client-side) navigation through the sidebar; on a phone the
// sidebar sits behind the menu button.
async function clickOfficeApplicantsLink(page: Page): Promise<void> {
  const menuButton = page.getByRole("button", { name: "Menü öffnen" });
  if (await menuButton.isVisible()) {
    await menuButton.click();
  }
  await page.getByRole("link", { name: "Bewerber:innen" }).first().click();
}

async function signOut(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Abmelden" }).click();
}

test.describe("Office and Lohn sessions are independent in one browser", () => {
  test.describe.configure({ mode: "serial" });

  test.beforeAll(async ({ serviceClient }) => {
    await ensureTestOfficeUser(serviceClient, { email: officeEmail, password: PASSWORD, fullName: "Olga Office" });
    await ensureTestOfficeUser(serviceClient, { email: officeOnlyEmail, password: PASSWORD });
    await ensureTestLohnUser(serviceClient, { email: lohnEmail, password: PASSWORD, fullName: "Lena Lohn" });
    await ensureTestLohnUser(serviceClient, {
      email: hannoverLohnEmail,
      password: PASSWORD,
      fullName: "Hanna Hannover",
      branch: "Hannover",
    });
  });

  // Per-document export evidence is durable (RESTRICT foreign keys), so the
  // tracker's applicant delete would fail; clear this spec's own first.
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
    await deleteTestOfficeUser(serviceClient, officeEmail);
    await deleteTestOfficeUser(serviceClient, officeOnlyEmail);
    await deleteTestLohnUser(serviceClient, lohnEmail);
    await deleteTestLohnUser(serviceClient, hannoverLohnEmail);
  });

  test("both portals stay signed in after the other one signs in, and survive refreshes", async ({ context }) => {
    const officePage = await context.newPage();
    const lohnPage = await context.newPage();

    await signIn(officePage, "office", officeEmail);
    await expectOfficeDashboard(officePage);

    // Lohn signs in second, in the same browser context.
    await signIn(lohnPage, "lohn", lohnEmail);
    await expectLohnDashboard(lohnPage);

    // The already-open Office tab is untouched: reload and in-app navigation.
    await officePage.bringToFront();
    await officePage.reload();
    await expectOfficeDashboard(officePage);
    await clickOfficeApplicantsLink(officePage);
    await expect(officePage).toHaveURL(/\/office\/applicants/);
    await expect(officePage.getByRole("heading", { name: "Bewerber:innen" }).first()).toBeVisible();

    await lohnPage.bringToFront();
    await lohnPage.reload();
    await expectLohnDashboard(lohnPage);

    // Reverse order: a signed-in Office user hitting the login page is sent
    // home, and neither that nor the revisit disturbs Lohn.
    await officePage.goto("/office/login");
    await expectOfficeDashboard(officePage);
    await lohnPage.reload();
    await expectLohnDashboard(lohnPage);
    await officePage.reload();
    await expectOfficeDashboard(officePage);
  });

  test("a second Office sign-in does not replace the Lohn session, and vice versa", async ({ context }) => {
    // Sign in Lohn first this time, then Office.
    const lohnPage = await context.newPage();
    const officePage = await context.newPage();
    await signIn(lohnPage, "lohn", lohnEmail);
    await signIn(officePage, "office", officeEmail);

    await lohnPage.reload();
    await expectLohnDashboard(lohnPage);
    await officePage.reload();
    await expectOfficeDashboard(officePage);

    // Two separate cookie families, one per portal.
    const names = (await context.cookies()).map((c) => c.name);
    expect(names.some((n) => n.startsWith("sb-office-"))).toBe(true);
    expect(names.some((n) => n.startsWith("sb-lohn-"))).toBe(true);
  });

  test("Office logout does not log out Lohn, and Lohn logout does not log out Office", async ({ context }) => {
    const officePage = await context.newPage();
    const lohnPage = await context.newPage();
    await signIn(officePage, "office", officeEmail);
    await signIn(lohnPage, "lohn", lohnEmail);

    await signOut(officePage);
    await expectOfficeLogin(officePage);
    await lohnPage.reload();
    await expectLohnDashboard(lohnPage);

    // Office back in, then Lohn out.
    await signIn(officePage, "office", officeEmail);
    await signOut(lohnPage);
    await expectLohnLogin(lohnPage);
    await officePage.reload();
    await expectOfficeDashboard(officePage);

    // Both gone at the end: the logouts really ended their own session.
    await signOut(officePage);
    await expectOfficeLogin(officePage);
    await lohnPage.goto("/lohn");
    await expectLohnLogin(lohnPage);
  });

  test("an Office-only session cannot reach Lohn, and a Lohn-only session cannot reach Office", async ({ context }) => {
    const page = await context.newPage();

    await signIn(page, "office", officeOnlyEmail);
    await page.goto("/lohn");
    await expectLohnLogin(page);
    await page.goto("/lohn/exported");
    await expectLohnLogin(page);
    // ...while the same browser's Office session is still fine.
    await page.goto("/office");
    await expectOfficeDashboard(page);
    await signOut(page);
    await expectOfficeLogin(page);

    await signIn(page, "lohn", lohnEmail);
    await page.goto("/office");
    await expectOfficeLogin(page);
    await page.goto("/office/applicants");
    await expectOfficeLogin(page);
    await page.goto("/lohn");
    await expectLohnDashboard(page);
    await signOut(page);
    await expectLohnLogin(page);
  });

  test("a rejected login in the other portal leaves live sessions alone, even for the same account", async ({ context }) => {
    const officePage = await context.newPage();
    const lohnPage = await context.newPage();
    await signIn(officePage, "office", officeEmail);

    // The signed-in Office account itself tries the Lohn login: denied, and
    // the rejected attempt must not revoke its live Office session.
    await lohnPage.goto("/lohn/login");
    await lohnPage.getByLabel("E-Mail-Adresse").fill(officeEmail);
    await lohnPage.getByLabel("Passwort").fill(PASSWORD);
    await lohnPage.getByRole("button", { name: "Anmelden" }).click();
    await expect(lohnPage.locator('p[role="alert"]')).toHaveText("E-Mail-Adresse oder Passwort ist falsch.");
    await lohnPage.goto("/lohn");
    await expectLohnLogin(lohnPage);
    await officePage.reload();
    await expectOfficeDashboard(officePage);

    // The mirror image: a live Lohn session survives a rejected Office login
    // (the Office tab is signed out first so the login form is reachable).
    await signOut(officePage);
    await expectOfficeLogin(officePage);
    await signIn(lohnPage, "lohn", lohnEmail);
    const attempt = await context.newPage();
    await attempt.goto("/office/login");
    await attempt.getByLabel("E-Mail-Adresse").fill(lohnEmail);
    await attempt.getByLabel("Passwort").fill(PASSWORD);
    await attempt.getByRole("button", { name: "Anmelden" }).click();
    await expect(attempt.locator('p[role="alert"]')).toHaveText("E-Mail-Adresse oder Passwort ist falsch.");
    await lohnPage.reload();
    await expectLohnDashboard(lohnPage);

    await signOut(lohnPage);
  });

  test("Lohn branch isolation holds next to a live Office session, and both portals see the same applicant", async ({
    context,
    serviceClient,
    tracker,
  }) => {
    const officeUserId = await resolveTestOfficeUserId(serviceClient, officeEmail);
    const applicant = await createExportedApplicantForTest(serviceClient, tracker, officeUserId);

    const officePage = await context.newPage();
    const lohnPage = await context.newPage();
    await signIn(officePage, "office", officeEmail);
    await signIn(lohnPage, "lohn", lohnEmail);

    // Office -> Lohn -> Office round trip in one browser, no re-login.
    await officePage.goto(`/office/applicants/${applicant.applicantId}`);
    await expect(officePage).toHaveURL(new RegExp(`/office/applicants/${applicant.applicantId}$`));
    await lohnPage.goto("/lohn/exported");
    await expect(lohnPage.locator(`a[href="/lohn/applicants/${applicant.applicantId}"]`)).toBeVisible();
    await officePage.reload();
    await expect(officePage).toHaveURL(new RegExp(`/office/applicants/${applicant.applicantId}$`));
    await expect(officePage.getByRole("heading", { name: "Bewerber:in nicht gefunden" })).toHaveCount(0);

    // A Lohn user of another branch, signed in next to the same Office
    // session, still sees nothing of this applicant.
    await lohnPage.getByRole("button", { name: "Abmelden" }).click();
    await expectLohnLogin(lohnPage);
    await signIn(lohnPage, "lohn", hannoverLohnEmail);
    await lohnPage.goto(`/lohn/applicants/${applicant.applicantId}`);
    await expect(lohnPage.getByRole("heading", { name: "Bewerber:in nicht gefunden" })).toBeVisible();
    await lohnPage.goto("/lohn/exported");
    await expect(lohnPage.locator(`a[href="/lohn/applicants/${applicant.applicantId}"]`)).toHaveCount(0);

    await officePage.reload();
    await expect(officePage).toHaveURL(new RegExp(`/office/applicants/${applicant.applicantId}$`));
    await signOut(lohnPage);
  });

  test("an invalid or missing session never renders a blank page", async ({ context }) => {
    const officePage = await context.newPage();
    const lohnPage = await context.newPage();
    await signIn(officePage, "office", officeEmail);
    await signIn(lohnPage, "lohn", lohnEmail);

    // Drop only the Office cookies while the Office tab is open on a
    // protected page: in-app navigation must end on the login page.
    const officeCookies = (await context.cookies()).filter((c) => c.name.startsWith("sb-office-"));
    expect(officeCookies.length).toBeGreaterThan(0);
    await context.clearCookies({ name: /^sb-office-/ });
    await officePage.bringToFront();
    await clickOfficeApplicantsLink(officePage);
    await expectOfficeLogin(officePage);

    // ... without having touched Lohn.
    await lohnPage.reload();
    await expectLohnDashboard(lohnPage);

    // A corrupted Lohn cookie is an unusable session: still a visible page
    // (login or the error boundary), never an empty document.
    const lohnCookies = (await context.cookies()).filter((c) => c.name.startsWith("sb-lohn-"));
    await context.clearCookies({ name: /^sb-lohn-/ });
    await context.addCookies(lohnCookies.map((c) => ({ ...c, value: "garbage" })));
    await lohnPage.goto("/lohn");
    await expect(
      lohnPage.getByRole("heading", { name: /Lohn Anmeldung|Etwas ist schiefgelaufen/ }),
    ).toBeVisible();
  });
});
