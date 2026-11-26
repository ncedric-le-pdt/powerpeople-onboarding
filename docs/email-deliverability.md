# Email deliverability, architecture and validation

Status: 2026-11-25. Read-only audit plus application-level changes. Nothing in DNS, the email provider or production configuration was modified.

## 1. Architecture (after this change)

Provider: **Resend** (HTTP API, `resend` SDK 6.18). Every email passes through one function, `deliverEmail` in `lib/email/deliver.ts`.

| Concern | Where | Notes |
|---|---|---|
| Sender identity | `lib/email/config.ts` | `Power People <address>`; address parsed from `RECOVERY_EMAIL_FROM`. Display name is fixed, whatever the env value carries. |
| Reply-To | `EMAIL_REPLY_TO` (optional) | Only set when a valid address is configured. Not invented. |
| Layout, escaping, link validation | `lib/email/layout.ts` | Templates describe typed blocks; HTML and plain text are rendered from the same blocks. 600px, preheader, light/dark, no images/scripts/forms/tracking. |
| Footer | `lib/email/layout.ts` + `config.ts` | Reason line, support line, optional `EMAIL_SUPPORT_ADDRESS`, `EMAIL_PRIVACY_URL`, `EMAIL_IMPRINT_URL` (render only when configured). |
| Headers | `lib/email/deliver.ts` | `Content-Language: de`; `Auto-Submitted: auto-generated` for system-initiated sends only. Message-ID, Date, MIME (multipart/alternative), Return-Path, DKIM come from the provider and are not forged. |
| Injection protection | `deliver.ts`, `config.ts` | CR/LF/control characters rejected in recipient, subject, sender, Reply-To; only absolute https links (loopback http for dev). |
| Provider tags | `deliver.ts` | `email_type`, `template_version` (no personal data). |
| Idempotency | unchanged | Same keys as before, passed through per sender. Manual "Nachreichung anfordern" still carries none (repeatable by design). |
| Logging | `deliver.ts` | Fixed operation string + code/classification/status + random `correlationId`; on acceptance `emailType`, `templateVersion`, `providerMessageId`. Never recipient, content, link or token. |

`List-Unsubscribe` is intentionally **not** added: every message is transactional/mandatory for an active application. A marketing-style unsubscribe would be wrong for these and no promotional mail exists.

## 2. Email inventory (all types that exist)

| Type | Trigger | Recipient | Sender fn (`lib/email/`) | Subject (new) | Idempotency | Auto-Submitted |
|---|---|---|---|---|---|---|
| `zvoove_invitation` | automatic invitation timer | applicant | `send-zvoove-invitation-email` | Ihre Bewerbung bei Power People – nächste Schritte | per attempt id | yes |
| `invitation_reminder` (start/continue) | Office, manual | applicant | `send-invitation-reminder-email` | Erinnerung: Ihre Bewerbung bei Power People starten / Ihre Bewerbung bei Power People fortsetzen | reminder row id | no |
| `document_reminder` | automatic reminder 1 | applicant | `send-document-reminder-emails` | Erinnerung: Vervollständigung Ihrer Bewerbungsunterlagen | per applicant+step | yes |
| `infection_protection_reminder` | automatic reminder 2 (only Infektionsschutz missing) | applicant | `send-document-reminder-emails` | Letzte Erinnerung: Ihre Infektionsschutzbelehrung bei Power People | per applicant+step | yes |
| `office_missing_documents_request` | Office "Nachreichung anfordern" | applicant | `send-document-reminder-emails` | Ihre fehlenden Unterlagen bei Power People | none (repeatable) | no |
| `document_rejection` | Office rejects a document | applicant | `send-document-reminder-emails` | Bitte ersetzen Sie ein Dokument Ihrer Bewerbung bei Power People | per attempt | no |
| `information_request` | Office "Informationen anfordern" | applicant | `send-information-request-email` | Rückfrage zu Ihrer Bewerbung bei Power People | per delivery id | no |
| `applicant_recovery` | applicant requests a magic link | applicant | `send-applicant-recovery-email` | Neuer Zugangslink zu Ihrer Bewerbung bei Power People | none | no |
| `belehrung_invitation` (initial/resend/reminder) | Office / Belehrungen jobs | applicant | `send-belehrung-invitation-email` | Ihre erforderlichen Belehrungen bei Power People / Neuer Link zu Ihren Belehrungen bei Power People / Erinnerung an Ihre ausstehenden Belehrungen | per send id | only `reminder` |
| `lohn_rejection_branch_notification` | Lohn rejects a document ([NOTIF-01](lohn-rejection-notification.md)) | Niederlassung (internal) | `rejection-branch-notification-service` | Dokument abgelehnt – [Name] | per notification | yes |

Old subjects: "Willkommen bei PowerPeople – Onboarding starten", "Erinnerung: Bitte starten/schließen Sie Ihr PowerPeople-Onboarding ab", "Erinnerung zu Ihrem Bewerberbogen", "Letzte Erinnerung: Infektionsschutzbelehrung", "Nachreichung fehlender Unterlagen", "Bitte Dokument ersetzen: <Dokumentname>", "Rückfrage zu Ihrer Bewerbung", "PowerPeople-Onboarding fortsetzen", "Ihre Belehrungen bei PowerPeople" (+ "– neuer Link"), "Erinnerung: Bitte erledigen Sie Ihre Belehrungen bei PowerPeople". The rejection subject no longer carries the document name (subjects show on lock screens).

Not created, because no such email exists today (a new email-triggering workflow needs approval): submission confirmation, renewal (Aktualisierung), completion confirmation. Supabase Auth emails are not used (applicants and staff do not sign in by email).

Register: all existing emails and the portal use formal "Sie". The brief's "Du" subjects and sentence were adapted to "Sie" (decision recorded in the session). The Infektionsschutz sentence therefore reads: "(Falls Sie noch keine Infektionsschutzbelehrung haben, können Sie sie hier online absolvieren.)".

## 3. Domain and infrastructure audit (read-only DNS, public resolvers)

`RECOVERY_EMAIL_FROM` is a production secret and was not readable. The domain below is **inferred** from DNS evidence of a Resend setup on `power-people.eu` and the portal host `bewerberbogen.power-people.eu`; it must be confirmed against the header of a real message.

| Check | Result | Class |
|---|---|---|
| SPF on `power-people.eu` | single record: `v=spf1 a include:spf.protection.outlook.com ~all` (Microsoft 365 mail). One record, few lookups. Does not list Resend, which is correct if the envelope sender is the `send.` subdomain. | Verified PASS (syntax); alignment needs header proof |
| Return-path domain `send.power-people.eu` | `v=spf1 include:amazonses.com ~all`, MX `feedback-smtp.eu-west-1.amazonses.com` (Resend's bounce routing via SES). Relaxed SPF alignment with `power-people.eu` holds. | Verified PASS (DNS); header proof needed |
| DKIM `resend._domainkey.power-people.eu` | TXT public key present, **1024-bit RSA** | Verified PASS (exists); **Configuration risk** (1024-bit is the weak end; 2048-bit preferred) |
| DMARC `_dmarc.power-people.eu` | `v=DMARC1; p=none;` — no `rua`, no `ruf`, no `pct` | Verified PASS (exists, valid); **Configuration risk**: monitoring only, no reports are collected, so there is no visibility |
| MX | Microsoft 365 | info |
| Resend click/open tracking at domain level | unknown (dashboard setting) | **Requires provider evidence** — rewritten tracking links on token URLs are a common spam signal |
| Real Authentication-Results for a spammed message | not available | **Requires production evidence** |
| Sending IPs / reputation | Resend shared AWS SES pool; per-IP reputation is not publicly verifiable | **Requires production evidence** (Google Postmaster, Microsoft SNDS) |
| PTR/HELO/TLS of sending hosts | owned by the provider, not by the application server | Not applicable to this app (the app server IP does not send mail) |
| Bounce/complaint handling | Resend suppresses hard-bounced addresses automatically; the app has no webhook receiver | see §6 |
| Provider limits/errors | `rate_limit`, `quota` classified in `resend-error-diagnostic.ts`; no limit data available | Requires provider evidence |

### Causes of spam placement

Verified: none can be named from DNS alone. The authentication records are structurally in place; the content/design weaknesses below are verified in the old templates.

Verified in old templates (now changed): subject with exclamation in the body ("willkommen bei PowerPeople!"), inconsistent sender name (`PowerPeople`), no preheader, no Reply-To, button-only link with no visible fallback, personal document name in a subject, inconsistent look across nine copies.

Suspected, unverified (need production evidence): DMARC `p=none` with no reports; 1024-bit DKIM; shared SES IP reputation and a low-volume sending domain; Resend tracking links; missing Reply-To/contact path; the applicant's mail provider treating token links to a young subdomain as suspicious.

## 4. Infrastructure action plan (administrator / provider — nothing applied)

1. **Obtain evidence first.** From one real mail that landed in spam (and one that landed in the inbox), a redacted original header: `Authentication-Results`, `Received-SPF`, `DKIM-Signature` (`d=`, `s=`), `Return-Path`. Confirms alignment and actual sending domain. Rollback: none (read-only).
2. **Resend dashboard:** confirm Domain status is *Verified*, and **disable click and open tracking** for the sending domain if enabled. Impact: no link rewriting on token links. Risk: none functional. Rollback: re-enable.
3. **DKIM key size:** ask whether Resend can rotate to a 2048-bit key (create new key, publish, switch, remove old). Do not invent the selector: use the value Resend shows. Risk: brief mismatch if the old record is removed before Resend switches. Rollback: keep the old selector until the new one verifies.
4. **DMARC reporting:** add a `rua=mailto:<monitored address>` to the existing `p=none` record, keep `p=none`, review aggregate reports for several weeks, and only then consider `p=quarantine`. Must first confirm every legitimate sender of power-people.eu (Microsoft 365, Resend, anything else). Do **not** move to enforcement now. Rollback: remove `rua`.
5. **Reply-To:** name a monitored mailbox and set `EMAIL_REPLY_TO` (and optionally `EMAIL_SUPPORT_ADDRESS`, `EMAIL_PRIVACY_URL`, `EMAIL_IMPRINT_URL`) in the deployment environment. Application restart needed. Rollback: unset.
6. **Reputation tools:** register `power-people.eu` in Google Postmaster Tools and Microsoft SNDS/JMRP; use the Resend dashboard for bounce/complaint rates.

## 5. Deliverability validation procedure

Use only approved test mailboxes owned by staff; never real applicants.

1. Deploy to a non-production environment with a verified sender and `RESEND_API_KEY`; trigger each type once to the test mailboxes (Gmail, Outlook/Hotmail, GMX, WEB.DE, Yahoo and iCloud where accounts exist).
2. For each message record: folder (inbox/spam), then open *Show original* and capture `Authentication-Results` (spf, dkim, dmarc = pass, with `header.d` aligned to the From domain), `Content-Language`, `Auto-Submitted`, presence of text/plain + text/html parts, absence of rewritten tracking links.
3. Check rendering on mobile and dark mode; images disabled still shows a working link.
4. Repeat after each infrastructure step in §4 and compare. Report results in four separate buckets: application-level tests, authentication results, provider acceptance (Resend dashboard status), observed placement.

Spam placement can be claimed improved only from step 2 evidence; passing unit tests proves rendering, not inbox placement.

## 6. Reliability and observability review

Findings (no business rule changed; reminder timing, eligibility, recipients and idempotency keys are untouched):

- Duplicate protection: DB claim/finalize state machines plus provider idempotency keys are intact for the automatic reminders, rejection, invitation, information request and Belehrungen. The manual "Nachreichung anfordern" send and the recovery email intentionally have none.
- Outcome semantics: three-way (`accepted`/`rejected`/`unknown`) is preserved for Belehrungen and information requests; two-state senders treat `unknown` as failed, as before. A thrown network error is now a returned result instead of an exception; see section 6a for what each caller does with it.
- Invalid recipients: classified as `rejected` / `invalid_recipient` in logs; they remain visible through existing failure states. Nothing is suppressed silently.
- Provider acceptance is logged as acceptance only, with a correlation id and the provider message id.

Proposals needing approval (not implemented):

- **Resend webhook receiver** (`email.delivered`, `email.bounced`, `email.complained`) writing a status to a new `email_delivery_events` table keyed by provider message id, shown to Office. Needs: provider webhook signing secret (Svix), a public route, a migration, and a decision on retention. Distinguishes sent / accepted / delivered / bounced / failed properly; without it only "accepted" is knowable.
- Persisting `emailType`, `templateVersion`, `correlationId` next to the existing message id columns (migration).
- Suppression list for permanently bounced addresses surfaced to Office (policy change).

## 7. Infektionsschutz provider URL

`INFECTION_PROTECTION_INSTRUCTION_URL` in `lib/onboarding/document-requirements.ts` is the one shared constant, now `https://www.dein-gesundheitszeugnis.de/products/infektionsschutz-erstbelehrung`. It feeds the portal link (unchanged label, `target="_blank"`, `rel="noopener noreferrer"`) and the reminder emails via `lib/email/missing-documents.ts`. In `document_reminder`, `infection_protection_reminder` and `office_missing_documents_request`, the sentence appears directly under the Infektionsschutzbelehrung list item, the whole sentence is the link, the plain-text part carries the full URL, and a small caption names the provider as external. It is absent when that document is not in the list. The internal Folgebelehrung is untouched.

## 8. Previews

Synthetic-data previews of all templates: `docs/email-previews/` (`.html` and `.txt`).

## 6a. Thrown send errors: caller and state-transition audit

A request that throws (network, timeout) now returns a failed result with code `SEND_THREW` instead of letting the exception escape. One caller also changed its handling of provider answers: for **automatic reminders** every unknown outcome (throw, 5xx / provider-internal error, `invalid_idempotent_request`, `concurrent_idempotent_requests`) leaves the claim unresolved. Definite rejections (other 4xx, rate limit, configuration) behave as before. The other callers treat provider answers as before.

| Caller | Before (throw) | Now | Effect |
|---|---|---|---|
| Automatic reminders, `processReminderStep` (`lib/applicants/reminder-service.ts`) | Throw: exception escaped `runAutomaticReminders`, claim stayed `claimed`. Provider 5xx / idempotency answer: finalized `failed` and retried on the next run | Unknown outcome: the claim is **left `claimed`** (not sent, not failed), counted in `failedCount`, logged as `SEND_OUTCOME_UNKNOWN`, batch continues | **No automatic retry**: the candidate list never offers a step with a `claimed` row again. Definite rejections are still finalized `failed` and retried |
| Zvoove invitation, `processZvooveInvitation` | Exception caught per row by the pass loop (`unexpected_error`); attempt left `claimed`, reclaimed after the staleness threshold | Returns outcome `send_outcome_unknown`; **no finalize call**; row stays `claimed`, same reclaim | Same state transitions. The 10-second discovery timer and its 5-minute failed-backoff are untouched |
| Document rejection notification | Exception caught, row finalized `failed` | Failed result, row finalized `failed` | Identical |
| Office "Nachreichung anfordern" | Exception reached the server action (unhandled) | Failed result with the generic Office error text | Office now sees the normal error message; nothing recorded either way (repeatable by design) |
| Applicant recovery request | Exception escaped only for eligible addresses, a signal that distinguishes existing from unknown addresses | Always `{ success: true }` to the caller, failure only logged | Removes that side channel. No success is claimed; the token row is left in place as before |
| Invitation reminder (Office) | Already caught, code `SEND_EXCEPTION` | Same code kept | Identical |
| Belehrungen invitation, information request | Already three-way with `SEND_THREW` as `unknown` | Same | Identical |

Verified properties:
- Failed invitations are never recorded `sent` (finalize `sent` requires `success: true`). An ambiguous Zvoove send is not recorded at all.
- A reminder is only finalized `sent` after `success: true`; unknown ones keep their claim, which blocks a second send.
- The provider idempotency keys are unchanged (per applicant and step for automatic reminders, per attempt for Zvoove, none for repeatable manual sends). The provider keeps a key for 24 hours; a retry is only safe with the same key and the same payload. A reminder retry cannot rebuild the payload (it mints a new recovery link and only the token hash is stored), which is why unknown reminder outcomes are not retried.

Unresolved reminders (for an operator; there is no automatic resolution):

```sql
select id, applicant_id, reminder_category, created_at from public.applicant_document_reminders
where reminder_type = 'automatic_reminder' and status = 'claimed' and created_at < now() - interval '30 minutes';
```

Known limitation, unchanged by this work: an unknown **Zvoove invitation** send is retried after the 10-minute stale-claim reclaim (or the 5-minute failed backoff) with a new attempt, link and idempotency key, so the recipient can receive a second invitation. Earlier links stay valid.
- The Zvoove failure code stored in `p_error_code` and returned as `errorCode` is the provider's own error name as before (an integration test asserts `provider_rejected`); the shared classifier's allowlisted code is used only in logs.
- Applicant-facing text is unchanged and generic; recovery stays enumeration-safe.

Regression tests: `tests/unit/email/network-error-callers.test.ts`, plus new cases in `tests/unit/applicants/reminder-service.test.ts` and `tests/unit/zvoove/invitation/processing-service.test.ts`.

Sender configuration check before release: `RECOVERY_EMAIL_FROM` must be either `address@domain` or `Name <address@domain>`. Any other shape now makes every send fail with `MISSING_SENDER_CONFIG` (logged, nothing sent). Verify the production value has one of those two shapes before deploying; the display name is replaced by "Power People" in both cases.
