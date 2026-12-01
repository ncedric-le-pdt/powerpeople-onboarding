# NOTIF-01: Niederlassung email on Lohn document rejections

When Lohn rejects a document, the applicant's Niederlassung receives an internal email. The applicant
email, permissions and rejection behaviour are unchanged. Office rejections send nothing new.

## How it works

1. A trigger on `lohn_document_checks` writes one `lohn_rejection_notifications` row in the same
   transaction as the rejection. If that insert fails, the rejection fails with it. Email delivery
   happens later and can never undo a rejection.
2. The Lohn action sends it after the response. Retries run on the existing document-reminders timer
   (every 15 minutes), after the reminders.
3. Recipients: `lib/config/branch-notification-recipients.ts`, resolved from the applicant's branch at
   the time of rejection. There is no fallback. Hamburg is not a branch yet and is handled separately.

| Result | Row |
| --- | --- |
| Provider accepted | `sent` |
| Definite refusal or configuration gap | retried after 15 min, 1 h, 4 h, 12 h; `failed` after 5 attempts |
| Timeout, 5xx, idempotency conflict, unrecognized error, stale claim after the send started | `unknown`, never resent automatically |
| Stale claim before the send started | retried (nothing was sent) |
| No branch, unmapped branch, content cannot be built | `blocked` |

"Accepted" means the provider took the message, not that it reached the inbox.

**Quota and configuration errors** (`daily_quota_exceeded`, `monthly_quota_exceeded`, rate limit, API
key, sender or app URL missing or refused) are definite refusals and use the same bound: 5 attempts over
about 17 hours, then `failed`, which a person resends after fixing the cause. Nothing retries without
bound. These sends share the sender key and quota with all other email; no sender pause applies to them.

**Timer budget.** The reminders unit allows 120 s. The sweep starts no send after 20 s of its own time,
at most 10 per run, and none later than 90 s after the request began.

**Archived applicants.** A Lohn rejection that the database accepts notifies the branch, whether or not
the applicant is archived or receives an email.

## Data, retention, access

- Copied at rejection time: branch, applicant name, document type and side, reason, Lohn name, time.
- Frozen before the first attempt: sender, recipient, subject, HTML, text and template version. Every
  later attempt sends exactly this, with the same provider idempotency key. The database refuses edits.
- Content is erased when a row becomes `sent` or `closed`, and 90 days after the rejection in any case
  (a still pending row then becomes `failed` / `EXPIRED`). Kept: ids, branch, states, times, branch
  mailbox, provider message id, payload hash. Rows are deleted with their applicant or document.
  The rejection reason itself stays in `lohn_document_checks`, as before. The sent message also exists
  at the email provider and in the branch mailbox, under their retention.
- No API role has any privilege on the tables. `service_role` may execute `maintain`, `claim`,
  `begin_send` and `settle`. Only the database owner can run `resolve` or change the switch.
- The reason is sent exactly as Lohn typed it. The rejection dialog says it also goes to the branch.

## Switch

Off after the migration. While off, rejections create no rows and nothing is sent, so turning it on
never notifies earlier rejections. Turning it off stops all delivery; rows created while it was on stay
`pending` and are sent if it is turned on again (within the 90 days).

```sql
update public.lohn_rejection_notification_settings set enabled = true, updated_at = now();
```

```sql
update public.lohn_rejection_notification_settings set enabled = false, updated_at = now();
```

## Rollout (every step needs approval)

1. Apply `20261203090000_lohn_rejection_branch_notifications.sql` with `psql -1 -v ON_ERROR_STOP=1`.
   Switch stays off. The old application is unaffected. The migration depends on no SEC-01 or later
   LCM-01 migration, so it may be applied before or after them, whatever the filename order.
2. Deploy the application. Apply the migration first: without it the sweep reports `ok: false`.
3. Controlled test, switch still off: set `LOHN_REJECTION_NOTIFICATION_TEST_RECIPIENT`, restart the
   app, then on the server, with `DOCUMENT_REMINDER_CRON_SECRET` loaded from `.env.local`:

   ```bash
   curl --fail-with-body -X POST -H "Authorization: Bearer $DOCUMENT_REMINDER_CRON_SECRET" http://127.0.0.1:3000/api/internal/lohn-rejection-notifications/test
   ```

   It sends one `[TEST]` email with fictitious content to that mailbox only, creates no row and does not
   change the switch. Check inbox or quarantine. Then remove the variable and restart.
4. Turn the switch on.

No timer or unit file changes.

## Manual reconciliation

Rows needing a person (the sweep also logs their counts, and returns them as
`branchRejectionNotifications.needsAttention`):

```sql
select id, status, branch, attempts, last_error_code, rejected_at, send_started_at, content_erased_at
from public.lohn_rejection_notifications
where status in ('unknown', 'failed', 'blocked')
order by rejected_at;
```

Run as the database owner, with your name as operator.

**`unknown`: the email may already have arrived.** First check the provider dashboard (tag
`email_type = lohn_rejection_branch_notification`, the branch mailbox and the time) and the branch
mailbox itself.

- It arrived:
  `select public.internal_lohn_rejection_notification_resolve('<id>', 'delivered', '<operator>');`
- Give up without sending:
  `select public.internal_lohn_rejection_notification_resolve('<id>', 'close', '<operator>');`
- Send again **accepting that the branch may receive it twice**. The provider suppresses a repeat of the
  same key only for about 24 hours. The identical frozen message is used:
  `select public.internal_lohn_rejection_notification_resolve('<id>', 'resend', '<operator>', true);`

Never change an `unknown` row with a plain `update`.

**`failed` or `blocked`** were never accepted. Fix the cause (`last_error_code`), then `resend` (the
message is rebuilt from the stored facts) or `close`. A row whose content was erased can only be closed.
A row without a branch cannot be repaired, because the branch at rejection time is immutable: inform the
branch by hand and close it.

## Rollback

Turn the switch off and deploy the previous application. The tables and functions can stay: with the
switch off the trigger writes nothing.
