# Belehrungen manual invitations (B2)

Migration: `supabase/migrations/20261103090000_belehrungen_manual_invitations.sql`
(additive; depends on B1 `20261102090000_belehrungen_module_foundation.sql`).

## Sending safeguards

- `BELEHRUNGEN_SEND_MODE` = `off` (default) | `preview` | `live`.
- `live` is locked in source (`BELEHRUNGEN_LIVE_SENDING_UNLOCKED = false` in
  `lib/belehrungen/config.ts`) and in the database
  (`belehrung_settings.live_sending_enabled = false`, no write grant; a live
  claim raises `P0005`). B3 must change both deliberately.
- `preview` records an `invitation_prepared` event only: no cycle, invitation,
  send or token, no email, never "Geschickt".
- Automatic invitations: no trigger, job or route exists; `automatic_invitations_enabled`
  is untouched. `tests/unit/belehrungen/automatic-invitations-disabled.test.ts` guards this.

## Flow of a live send (claim -> send -> finalize)

1. `office_claim_belehrung_invitation` (one transaction under the applicant row
   lock): scope check, idempotency by request key, in-flight / hourly-limit /
   eligibility / cooldown checks, creates cycle + invitation (initial only),
   a `claimed` send and a `prepared` token (hash only).
2. The email is sent once (Resend idempotency key = send id).
3. `office_finalize_belehrung_send`:
   - `sent` (provider accepted): token becomes `active`, older tokens
     `superseded`, a pending invitation becomes `sent`, the cycle `invited`
     (= Geschickt).
   - `failed` (provider rejected): token revoked; the previous link is untouched.
   - `unknown` (timeout, 5xx, lost response, dead process after 10 min): nothing
     activated, nothing becomes Geschickt, never retried automatically.

## Kinds and their effect

| Kind | Needs | Token effect | History event |
|---|---|---|---|
| initial | no live invitation | new token, active once accepted | `invitation_sent` |
| resend | live invitation (pending or sent) | old link stays valid until the replacement is accepted, then superseded | `resend_sent` |
| reminder | sent invitation | same swap as resend | `reminder_sent` |
| email correction | any | all active and prepared tokens revoked immediately; invitation `revoked`; an `invited` cycle returns to `pending` (Exportiert) | `email_corrected` (+ `invitation_revoked`) |

Cooldown: `BELEHRUNGEN_RESEND_COOLDOWN_MINUTES` (default 10) after an accepted
or possibly accepted (`unknown`) send; failed deliveries never start it.

## Employee side (B3)

`/belehrungen/start/<token>` is now the entry of the employee portal (see
`docs/belehrungen-portal.md`): an interstitial whose button exchanges the token
for a server-side session. B3 is what produces "Noch offen" (first video start)
and "Abgegeben" (final submission). Live sending is still locked.
