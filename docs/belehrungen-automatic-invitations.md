# Belehrungen: automatic first invitation (BEL-P8)

Applicants exported **before** the digital Belehrungen go-live already signed the paper Belehrungen. They are never
invited automatically. Applicants whose **first qualifying full export** is at or after the go-live timestamp are.

Nothing here is active after the migration: `automatic_invitations_enabled = false`, `automatic_enabled_at` is NULL,
no timer is installed by this change and `live_sending_enabled` stays false. Every step below needs its own
production authorization.

## Rules

| | Rule |
|---|---|
| Classification | **Historical** = the earliest qualifying full export (`success`, `already_current` or `partial_success`) is before `automatic_enabled_at`, or the cutoff is NULL. A later re-export never changes it. |
| Automatic eligibility | New applicant, a full export with `success` or `already_current` (a `partial_success` alone never sends), a verified zvoove link (Personalnummer and resolved resource id), not archived, a valid invitation email, no cycle or only an unfinished first cycle without a live invitation. |
| Cutoff | Set once by the database owner, not in the past (5 minutes tolerance), never moved or cleared (guard trigger). The automatic flag can only be switched on once the cutoff has been reached. |
| Manual | Office can invite one historical applicant individually after an explicit confirmation (checked in the database: `historical_unconfirmed` otherwise). A bulk never invites a historical applicant; select-all skips them; they carry the marker "Historisch (Papier)". |

## Failures

| Situation | Behaviour |
|---|---|
| No / invalid email, no verified link, partial export only | Not due, **not retried**. Listed under "Automatische Einladung: Ausnahmen" with a reason code (`missing_email`, `invalid_email`, `no_verified_link`, `partial_export_only`). Fixing the cause makes the applicant due again by itself. |
| Confirmed failed send | Retried at most 3 times: after 15 minutes, 1 hour, 4 hours. Then the exception `send_failed_exhausted`; Office invites manually. |
| Unknown provider outcome | The invitation stays pending: nothing is sent again automatically. Office resolves it with the existing unknown-send recovery. |

Idempotency (request key `belehrung-initial:<applicant>:<attempt>`), one claimed send per applicant, cooldown, the
hourly limit, branch scoping and `live_sending_enabled` are the existing mechanisms.

## Go-live (owner, after authorization; NOT executed by any deploy)

Review first:

```sql
select automatic_invitations_enabled, automatic_enabled_at, live_sending_enabled from public.belehrung_settings;
-- applicants that would count as new at a given cutoff (replace the timestamp):
select count(*) from public.internal_belehrung_confirmed_exports('Mannheim') where exported_at >= timestamptz '2026-12-01 00:00+01';
```

1. Set the cutoff (once; it cannot be changed afterwards): `update public.belehrung_settings set automatic_enabled_at = now();`
   Everything exported before this moment is historical.
2. Only then, and only with separate authorization, enable automatic sending:
   `update public.belehrung_settings set automatic_invitations_enabled = true;`
   (also needs `live_sending_enabled = true`, `BELEHRUNGEN_SEND_MODE=live` and the installed jobs timer of BEL-P6).

Switching the flag off again is always allowed; the cutoff stays, so nobody historical can become new.
