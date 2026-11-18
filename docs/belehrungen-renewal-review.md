# Belehrungen: recording the review of the renewal interval

**Status: prepared, NOT executed.** The owner approved a **12-month** renewal interval for BOTH the
Sicherheitsbelehrung and the Folgebelehrung on 2026-11-18 (deliberately stricter than the statutory two years of
§ 43 Abs. 4 IfSG for the Folgebelehrung). The calculation in the database already uses 12 months. What is still
empty is `belehrung_settings.renewal_interval_reviewed_at`, the recorded review that the renewal automation
(BEL-P6) requires before it can ever be switched on. Recording it does not change the interval, does not switch
anything on and is a separate step from the activation of the renewal automation, which needs its own approval.

## What makes the record auditable and not backdatable

Migration `20261119230000_belehrung_renewal_review_record.sql` (no data change):

- `belehrung_record_renewal_review(actor, interval_months, statement)` is the only supported way to record the
  review. It has **no timestamp parameter**: the review time is the database clock at the moment of the call.
- It needs the exact sentence `Ich bestätige das Erneuerungsintervall von 12 Monaten für Sicherheitsbelehrung und
  Folgebelehrung` (the number is the interval stored at that moment) and the name of the person confirming. It refuses
  when the interval is no longer the one the caller looked at, and it is a no-op that reports the first review
  when one exists (the original time is never replaced).
- Every recorded review is an immutable row in `belehrung_settings_events` (who, which interval, the sentence, the
  time). No update, delete or truncate is possible.
- A trigger on `belehrung_settings` refuses any other way to set the review: only "now", only from "not reviewed",
  only together with the matching audit event of the same transaction, so even a direct `UPDATE` by the database owner
  cannot backdate it or set it silently. Changing `renewal_interval_months` clears the review, so a review always
  refers to the interval it was given for.

The audit records the name the operator supplies (this path has no individual login): a tamper-evident record of
the decision and its time, not an identity check.

## Production operation (to be run only during the approved rollout, with explicit authorization)

Order inside the rollout: back up the database, apply the migrations in timestamp order, deploy and restart the
application, run the smoke tests, then this step. Run it on the application server against the loopback gateway.

```bash
# 1. dry run: reads only; shows the interval, whether it was already reviewed and the exact sentence
SUPABASE_INTERNAL_URL=http://127.0.0.1:8000 SUPABASE_SECRET_KEY=... node scripts/belehrungen/record-renewal-review.mjs

# 2. after the explicit go-ahead, record it (the sentence is the one printed by the dry run)
node scripts/belehrungen/record-renewal-review.mjs --execute --by "<name of the owner>" \
  --statement "Ich bestätige das Erneuerungsintervall von 12 Monaten für Sicherheitsbelehrung und Folgebelehrung"
```

(`SUPABASE_SECRET_KEY` comes from the server's own environment file; never paste it into a ticket or log.)

Verify afterwards, read-only:

```sql
select renewal_interval_months, renewal_interval_reviewed_at, automatic_renewal_enabled, live_sending_enabled
  from public.belehrung_settings;                       -- reviewed_at = the time of the call; automation still false
select event_type, renewal_interval_months, actor, statement, created_at
  from public.belehrung_settings_events;                -- exactly one row
```

The two timestamps must be equal. If the wrong person or sentence was recorded, nothing can be edited: the review is
cleared only by a reviewed change of the interval value or by a reviewed migration, and the event stays as history.

## What this step does NOT do

- It does not enable `automatic_renewal_enabled` or `automatic_reminders_enabled` (BEL-P6 ships them off and
  they have no write grant; switching them on is a separate reviewed change with its own approval).
- It does not enable live invitations or any zvoove write.
