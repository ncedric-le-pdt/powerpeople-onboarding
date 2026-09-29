import { test, expect } from "../helpers/e2e/fixtures";
import { createSyntheticApplicant, saveValidPersonalData } from "../helpers/applicant-fixtures";
import { expectRpcSuccess } from "../helpers/rpc";
import { mintRecoveryToken, recoveryUrlPath, expireRecoveryToken } from "../helpers/e2e/recovery";
import { listMailpitMessages } from "../helpers/e2e/mailpit";
import { generateSyntheticApplicantEmail } from "../helpers/test-data";

const RESUME_TOKEN_COOKIE_NAME = "pp_onboarding_v1";

// Ticket 5.12.5 section 11/16: recovery request through the real UI,
// magic-link consumption through direct navigation. See this file's
// own final-report discrepancy note — this app sends the recovery
// email via Resend (a real external API), never through Supabase
// Auth's local SMTP relay, so local Mailpit structurally cannot
// capture it; requestApplicantRecovery() also never returns the raw
// token by design (only its SHA-256 hash is ever stored). Token
// minting below uses the same public create_applicant_recovery_token
// RPC the production code itself calls, capturing the raw value at
// creation time — the only place it legitimately exists.
test.describe("Recovery request (real UI)", () => {
  test("a known email shows the neutral confirmation and sends no local-SMTP email", async ({
    page,
    serviceClient,
    tracker,
  }) => {
    const applicant = await createSyntheticApplicant(serviceClient);
    tracker.track(applicant.applicantId);

    const before = await listMailpitMessages();

    await page.goto("/start");
    await page.getByRole("button", { name: "Sie haben bereits begonnen? Vorgang fortsetzen" }).click();
    await page.getByLabel("E-Mail-Adresse").fill(applicant.email);
    await page.getByRole("button", { name: "Link anfordern" }).click();

    await expect(page.getByRole("status")).toBeVisible();
    await expect(page.getByLabel("E-Mail-Adresse")).toHaveCount(0);

    const after = await listMailpitMessages();
    expect(after.total).toBe(before.total);
  });

  test("an unknown email shows the exact same neutral confirmation and sends no email", async ({ page }) => {
    const before = await listMailpitMessages();

    await page.goto("/start");
    await page.getByRole("button", { name: "Sie haben bereits begonnen? Vorgang fortsetzen" }).click();
    await page.getByLabel("E-Mail-Adresse").fill(generateSyntheticApplicantEmail());
    await page.getByRole("button", { name: "Link anfordern" }).click();

    const status = await page.getByRole("status").textContent();
    expect(status).toContain(
      "Falls zu dieser E-Mail-Adresse ein Vorgang existiert, haben wir Ihnen einen Link zum Fortsetzen gesendet.",
    );

    const after = await listMailpitMessages();
    expect(after.total).toBe(before.total);
  });
});

test.describe("Magic-link consumption", () => {
  test("opening a valid token link renders the confirmation page without consuming the token or creating a session", async ({
    page,
    context,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const applicant = await createSyntheticApplicant(serviceClient);
    tracker.track(applicant.applicantId);

    const minted = await mintRecoveryToken(serviceClient, applicant.email);
    expect(minted.eligible).toBe(true);

    await page.goto(recoveryUrlPath(minted.rawToken));
    await expect(page.getByRole("heading", { name: "Onboarding fortsetzen" })).toBeVisible();
    await expect(page).not.toHaveURL(/\/recover\/invalid$/);

    const { rows } = await dbPool.query(
      "select consumed_at from public.applicant_recovery_tokens where id = $1",
      [minted.recoveryTokenId],
    );
    expect(rows[0].consumed_at).toBeNull();

    const cookies = await context.cookies();
    expect(cookies.find((cookie) => cookie.name === RESUME_TOKEN_COOKIE_NAME)).toBeUndefined();

    // Opening the same link again is still side-effect-free — repeated
    // GETs (an email-security scanner, a link preview, a duplicate
    // click) can never consume the token.
    await page.goto(recoveryUrlPath(minted.rawToken));
    await expect(page.getByRole("heading", { name: "Onboarding fortsetzen" })).toBeVisible();
    const { rows: rowsAfterSecondGet } = await dbPool.query(
      "select consumed_at from public.applicant_recovery_tokens where id = $1",
      [minted.recoveryTokenId],
    );
    expect(rowsAfterSecondGet[0].consumed_at).toBeNull();
  });

  test("clicking through the confirmation page consumes the token, redirects to the applicant's correct current step, and sets a fresh session cookie", async ({
    page,
    context,
    serviceClient,
    tracker,
  }) => {
    const applicant = await createSyntheticApplicant(serviceClient);
    tracker.track(applicant.applicantId);
    expectRpcSuccess(await saveValidPersonalData(serviceClient, applicant.applicantId, { nationality: "Deutschland" }));

    const minted = await mintRecoveryToken(serviceClient, applicant.email);
    expect(minted.eligible).toBe(true);

    await page.goto(recoveryUrlPath(minted.rawToken));
    await page.getByRole("button", { name: "Onboarding fortsetzen" }).click();

    // current_step is 2 after a successful personal-data save, so
    // consumption should land one step further, on Address.
    await expect(page).toHaveURL(/\/address$/);
    await expect(page.getByRole("heading", { name: "Adresse und Kontakt" })).toBeVisible();

    const cookies = await context.cookies();
    const sessionCookie = cookies.find((cookie) => cookie.name === RESUME_TOKEN_COOKIE_NAME);
    expect(sessionCookie).toBeDefined();
    expect(sessionCookie!.value).not.toBe(minted.rawToken);
  });

  // Ticket: invitation welcome page. A never-started applicant
  // (current_step still at its default of 1 — no personal-data save
  // yet, same real state a freshly Zvoove-imported applicant is always
  // in) must land on the welcome page, not be skipped past it. Uses the
  // exact same self-service recovery token-minting mechanism as every
  // other test in this file — deliberately not distinguishing invitation
  // from self-service recovery, per this ticket's own approved product
  // decision (current_step === 1 is the only signal that matters).
  test("consuming a valid token for a never-started applicant lands on the welcome page, and 'Onboarding starten' proceeds to personal-data", async ({
    page,
    serviceClient,
    tracker,
  }) => {
    const applicant = await createSyntheticApplicant(serviceClient);
    tracker.track(applicant.applicantId);

    const minted = await mintRecoveryToken(serviceClient, applicant.email);
    expect(minted.eligible).toBe(true);

    await page.goto(recoveryUrlPath(minted.rawToken));
    await page.getByRole("button", { name: "Onboarding fortsetzen" }).click();

    // Root onboarding route (no step suffix) — the welcome step's own
    // route per lib/onboarding/steps.ts's getStepRoutePath.
    await expect(page).toHaveURL(/\/onboarding\/[^/]+$/);
    // No first_name has been saved yet (applicant_profiles exists but
    // first_name is still null) — the graceful, no-name heading.
    await expect(page.getByRole("heading", { name: "Willkommen bei PowerPeople!" })).toBeVisible();

    const cta = page.getByRole("link", { name: "Onboarding starten" });
    await expect(cta).toBeVisible();
    await cta.click();

    await expect(page).toHaveURL(/\/personal-data$/);
  });

  test("a terminal-status applicant is always sent to Review, regardless of current_step", async ({
    page,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const applicant = await createSyntheticApplicant(serviceClient);
    tracker.track(applicant.applicantId);
    await dbPool.query("update public.applicants set status = 'submitted' where id = $1", [
      applicant.applicantId,
    ]);

    const minted = await mintRecoveryToken(serviceClient, applicant.email);
    await page.goto(recoveryUrlPath(minted.rawToken));
    await page.getByRole("button", { name: "Onboarding fortsetzen" }).click();

    await expect(page).toHaveURL(/\/review$/);
  });

  test("submitting an already-consumed token fails safely, without a second session mutation", async ({
    page,
    context,
    serviceClient,
    tracker,
  }) => {
    const applicant = await createSyntheticApplicant(serviceClient);
    tracker.track(applicant.applicantId);
    const minted = await mintRecoveryToken(serviceClient, applicant.email);

    await page.goto(recoveryUrlPath(minted.rawToken));
    await page.getByRole("button", { name: "Onboarding fortsetzen" }).click();
    // A never-started applicant (current_step === 1) lands on Welcome —
    // wait for that concrete destination, not a weak negative URL
    // assertion that could pass before the navigation actually settles.
    await expect(page.getByRole("heading", { name: "Willkommen bei PowerPeople!" })).toBeVisible();

    const cookiesAfterFirst = await context.cookies();
    const sessionCookieAfterFirst = cookiesAfterFirst.find((cookie) => cookie.name === RESUME_TOKEN_COOKIE_NAME);
    expect(sessionCookieAfterFirst).toBeDefined();

    // Opening the same link again still renders the confirmation page —
    // GET never reveals that the token is already dead.
    await page.goto(recoveryUrlPath(minted.rawToken));
    await expect(page.getByRole("heading", { name: "Onboarding fortsetzen" })).toBeVisible();

    // Only the explicit second submission actually fails.
    await page.getByRole("button", { name: "Onboarding fortsetzen" }).click();
    await expect(page).toHaveURL(/\/onboarding\/recover\/invalid$/);
    await expect(page.getByRole("heading", { name: "Sitzung nicht verfügbar" })).toBeVisible();

    // The session established by the first, legitimate submission was
    // never touched by the second, failed one.
    const cookiesAfterSecond = await context.cookies();
    const sessionCookieAfterSecond = cookiesAfterSecond.find((cookie) => cookie.name === RESUME_TOKEN_COOKIE_NAME);
    expect(sessionCookieAfterSecond?.value).toBe(sessionCookieAfterFirst!.value);
  });

  test("a prefetch/duplicate GET before the user acts cannot invalidate the token — the legitimate submission still succeeds", async ({
    page,
    serviceClient,
    tracker,
  }) => {
    const applicant = await createSyntheticApplicant(serviceClient);
    tracker.track(applicant.applicantId);
    const minted = await mintRecoveryToken(serviceClient, applicant.email);

    // Simulates an email-security scanner or link-preview fetch: visits
    // the link (and even re-visits it) before any real user action.
    await page.goto(recoveryUrlPath(minted.rawToken));
    await page.goto(recoveryUrlPath(minted.rawToken));
    await page.goto(recoveryUrlPath(minted.rawToken));

    // The genuine, later, explicit action still succeeds: a never-started
    // applicant lands on the welcome route. Asserting the positive
    // destination (not merely "not /invalid", which passes before the
    // submission has even finished) also guarantees the consumption
    // transaction has completed before the tracker deletes the
    // applicant — otherwise that delete can deadlock against it.
    await page.getByRole("button", { name: "Onboarding fortsetzen" }).click();
    await expect(page).toHaveURL(/\/onboarding\/[^/]+$/);
    await expect(page.getByRole("heading", { name: "Willkommen bei PowerPeople!" })).toBeVisible();
  });

  test("issuing a second token invalidates the first", async ({ page, serviceClient, tracker }) => {
    const applicant = await createSyntheticApplicant(serviceClient);
    tracker.track(applicant.applicantId);

    const first = await mintRecoveryToken(serviceClient, applicant.email);
    const second = await mintRecoveryToken(serviceClient, applicant.email);
    expect(second.recoveryTokenId).not.toBe(first.recoveryTokenId);

    await page.goto(recoveryUrlPath(first.rawToken));
    await page.getByRole("button", { name: "Onboarding fortsetzen" }).click();
    await expect(page).toHaveURL(/\/onboarding\/recover\/invalid$/);

    // Positive destination, for the same reason as the prefetch test above.
    await page.goto(recoveryUrlPath(second.rawToken));
    await page.getByRole("button", { name: "Onboarding fortsetzen" }).click();
    await expect(page).toHaveURL(/\/onboarding\/[^/]+$/);
    await expect(page.getByRole("heading", { name: "Willkommen bei PowerPeople!" })).toBeVisible();
  });

  test("an expired token fails, but only after the confirmation page is submitted", async ({
    page,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const applicant = await createSyntheticApplicant(serviceClient);
    tracker.track(applicant.applicantId);
    const minted = await mintRecoveryToken(serviceClient, applicant.email);
    await expireRecoveryToken(dbPool, minted.recoveryTokenId!);

    await page.goto(recoveryUrlPath(minted.rawToken));
    // The confirmation page itself never validates the token — it looks
    // identical to a valid one.
    await expect(page.getByRole("heading", { name: "Onboarding fortsetzen" })).toBeVisible();

    await page.getByRole("button", { name: "Onboarding fortsetzen" }).click();
    await expect(page).toHaveURL(/\/onboarding\/recover\/invalid$/);
  });

  test("a malformed/unknown token renders the same confirmation page, and fails the same way on submission, without leaking which reason", async ({
    page,
  }) => {
    await page.goto("/onboarding/recover/not-a-real-token-at-all");
    await expect(page.getByRole("heading", { name: "Onboarding fortsetzen" })).toBeVisible();

    await page.getByRole("button", { name: "Onboarding fortsetzen" }).click();
    await expect(page).toHaveURL(/\/onboarding\/recover\/invalid$/);
    await expect(page.getByRole("heading", { name: "Sitzung nicht verfügbar" })).toBeVisible();
  });
});
