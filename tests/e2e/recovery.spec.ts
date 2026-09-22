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
  test("consuming a valid token redirects to the applicant's correct current step and sets a fresh session cookie", async ({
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

    await expect(page).toHaveURL(/\/review$/);
  });

  test("reusing an already-consumed token fails", async ({ page, serviceClient, tracker }) => {
    const applicant = await createSyntheticApplicant(serviceClient);
    tracker.track(applicant.applicantId);
    const minted = await mintRecoveryToken(serviceClient, applicant.email);

    await page.goto(recoveryUrlPath(minted.rawToken));
    await expect(page).not.toHaveURL(/\/recover\/invalid$/);

    // Second visit — the token was consumed by the first.
    await page.goto(recoveryUrlPath(minted.rawToken));
    await expect(page).toHaveURL(/\/onboarding\/recover\/invalid$/);
    await expect(page.getByRole("heading", { name: "Sitzung nicht verfügbar" })).toBeVisible();
  });

  test("issuing a second token invalidates the first", async ({ page, serviceClient, tracker }) => {
    const applicant = await createSyntheticApplicant(serviceClient);
    tracker.track(applicant.applicantId);

    const first = await mintRecoveryToken(serviceClient, applicant.email);
    const second = await mintRecoveryToken(serviceClient, applicant.email);
    expect(second.recoveryTokenId).not.toBe(first.recoveryTokenId);

    await page.goto(recoveryUrlPath(first.rawToken));
    await expect(page).toHaveURL(/\/onboarding\/recover\/invalid$/);

    await page.goto(recoveryUrlPath(second.rawToken));
    await expect(page).not.toHaveURL(/\/recover\/invalid$/);
  });

  test("an expired token fails", async ({ page, serviceClient, dbPool, tracker }) => {
    const applicant = await createSyntheticApplicant(serviceClient);
    tracker.track(applicant.applicantId);
    const minted = await mintRecoveryToken(serviceClient, applicant.email);
    await expireRecoveryToken(dbPool, minted.recoveryTokenId!);

    await page.goto(recoveryUrlPath(minted.rawToken));
    await expect(page).toHaveURL(/\/onboarding\/recover\/invalid$/);
  });

  test("a malformed/unknown token fails the same way, without leaking which reason", async ({ page }) => {
    await page.goto("/onboarding/recover/not-a-real-token-at-all");
    await expect(page).toHaveURL(/\/onboarding\/recover\/invalid$/);
    await expect(page.getByRole("heading", { name: "Sitzung nicht verfügbar" })).toBeVisible();
  });
});
