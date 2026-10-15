# Submission network evidence (EIN-03) - collection OFF

Goal: stronger technical evidence of which session and network submitted an onboarding form, for the case
that an applicant disputes having submitted it. It **supplements** the submission timestamp, the verified
onboarding session, the form version, the immutable snapshot and its SHA-256, and the applicant's own
declarations. **An IP address does not prove identity** (shared connections, carrier NAT, VPNs, mobile
networks, public Wi-Fi) and the User-Agent is whatever the browser claims. The receipt says so.

**This change collects nothing.** Applying the migration and deploying the application leave every
submission exactly as before (schema `submission-snapshot/1`, network "not_collected"). Collection starts only
when the database owner activates it (below), which requires decisions that are not made in this repository.

## What is collected, and what is not

| Collected (future submissions only) | Source |
|---|---|
| Client IP address | `X-Real-IP`, set by the production nginx from `$remote_addr` |
| Browser User-Agent (max 512 characters) | `User-Agent` request header, client-claimed |
| Time of recording | the submission instant (`submitted_at`) |
| Collection status | `collected` / `unavailable` |

Not collected, by design: GPS or any geolocation, canvas/font/hardware fingerprints, cookies or identifiers set
for tracking, third-party services of any kind, `X-Forwarded-For`, referrer, screen/device details.

## Data flow

1. The applicant presses "Absenden"; `submitReviewAction` (server action) verifies the session
   (resume-token cookie + URL id) and the catalog the page was rendered from.
2. Only if `SUBMISSION_NETWORK_EVIDENCE_ENABLED` is exactly `true`, the action reads the request headers on the
   server (`lib/applicants/network-evidence.ts`): address from `X-Real-IP` only (validated with `net.isIP`),
   User-Agent bounded to 1024 characters. Nothing comes from the form values; the action has no such parameter.
3. `submit_applicant_onboarding_v2` receives them as optional `p_client_ip` / `p_user_agent`. Inside the same
   transaction that builds the snapshot, `internal_build_network_evidence` validates and builds the `network`
   object, **only** if collection is active in the database (see Activation) **and** the applicant acknowledged
   exactly the privacy notice version named by the activation. Otherwise it returns NULL and the snapshot is
   byte-for-byte what it would have been.
4. The receipt renderer prints the three states distinctly.

## Schema `submission-snapshot/2`

Differs from `/1` in two places only: `schema` and `network`. Existing `/1` rows are never touched and keep
verifying by their stored hash (a migration test compares all `/1` rows before and after).

```
network: {
  status: "collected" | "unavailable",
  reason: null | "ip_missing" | "ip_invalid",
  client_ip: string | null,          // canonical host form, never a CIDR
  ip_source: "nginx_x_real_ip" | null,
  user_agent: string | null,         // verbatim within 512 characters
  user_agent_status: "present" | "absent" | "invalid",
  user_agent_truncated: boolean,
  captured_at: "<UTC, same fixed format as submitted_at>"
}
```

* "Nicht erhoben" = `/1` (or collection inactive). "Nicht verfügbar" = `unavailable`. `collected` = recorded values.
* A missing or invalid address never blocks a submission; it is recorded as `unavailable` with the reason.
* Validation (database, authoritative): address text of `[0-9a-fA-F:.]` only, at most 45 characters, parses as a
  single host address, loopback/unspecified/multicast refused (a proxy misconfiguration must not be recorded as
  a client). User-Agent: control characters or line separators refuse the value; longer values are truncated and
  flagged.
* Legacy (five-argument) submissions never collect.

## Safeguards against accidental activation

1. **Application flag**, default off: nothing is read from the request unless the variable is exactly `true`.
2. **Database activation record** (`submission_network_evidence_events`, append-only). `enable_submission_network_evidence`
   and `disable_submission_network_evidence` are executable by **no application role** (not `service_role`,
   `anon` or `authenticated`); only the database owner can run them, with psql on the server. Enabling requires:
   a privacy-notice version registered in a form catalog, an approval reference, the retention decision, the
   viewers decision and an explicit `proxy_trust_verified = true`. Every call is recorded with who and when.
3. **Privacy-notice binding**: collection applies only to applicants who acknowledged exactly the privacy notice
   version named in the activation. An applicant who saw an older notice is never recorded.

Both 1 and 2 are needed to collect anything. With only the flag on, the values are dropped by the database.

## GDPR review (to be confirmed by the data-protection officer / counsel - not legal advice)

* **Personal data**: an IP address and a User-Agent combined with a named submission are personal data.
* **Lawful basis (decision)**: candidates are Art. 6(1)(f) GDPR (legitimate interest in proving that and how a
  submission was made, defending legal claims), and, as the processing happens in a recruitment/onboarding
  context, § 26 BDSG. A documented balancing test is needed. Consent is not suitable as the only basis (a
  required step; the applicant could not refuse without losing the process).
* **Data minimisation**: two technical values and a timestamp, collected once at the final submission, not on
  every request; no profiling, no analytics, no geolocation. Purpose limitation: dispute evidence only, never
  monitoring. Alternative with less data (decision): store a truncated address (IPv4 /24, IPv6 /48) - weaker
  evidence, less personal data.
* **Transparency (Art. 13)**: the privacy notice must say that IP address and browser information are recorded
  at submission, why, on which basis, for how long, who can see them and who receives them. The current notice
  (`2026-09-04-v1`) does not mention it. A new notice means a new catalog version (new `privacy_notice.version`);
  the activation names that version.
* **Retention (decision, constrained)**: the values live **inside the immutable snapshot** and are kept exactly as
  long as the snapshot, which also holds IBAN, tax id and social-insurance number. The only erasure path is the
  existing guarded cascade of deleting the whole applicant. A shorter retention for the network values alone would
  need a different design (values in a separate table with a deletion job and only a commitment in the snapshot),
  which weakens the evidence after deletion. Decide whether "same as the snapshot" is acceptable.
* **Access**: Office users of the applicant's branch and Lohn users (for exported applicants) can open the receipt
  PDF, which would then show the values. No applicant access, no snapshot access (the snapshot reader is bound to a
  generation claim, see `docs/submission-receipt.md`). **If the Zvoove receipt export is ever enabled, the PDF
  (with these values) is sent to Zvoove: a further recipient to disclose and decide.**
* **Records**: update the record of processing activities (Art. 30); check whether a DPIA is needed (unlikely for
  two technical values, but document the assessment).
* **Logging**: no code path logs the address or User-Agent (tests assert it for the submit service); errors carry
  closed codes only.

## Proxy trust (must be verified on production before activation)

`X-Real-IP` is trustworthy only because nginx **replaces** it with `$remote_addr` for every request
(`proxy_set_header X-Real-IP $remote_addr;` in `location /`) and because Next.js listens on `127.0.0.1:3000` only.
It stops being trustworthy if a CDN, load balancer or second proxy is placed in front of nginx (then `$remote_addr`
is that device) or if the application becomes reachable without nginx. Verify with `deploy/nginx/README-log-hardening.md`
("What must be verified on production first"). `X-Forwarded-For` is never read: nginx appends to it, so its leftmost
value is client-controlled. Vercel preview deployments do not set `X-Real-IP` the same way; never enable the flag there.

## Activation runbook (only after every decision above is made and recorded)

1. Updated privacy notice approved and shipped as a new catalog version (normal catalog process).
2. Proxy trust verified on production (nginx README).
3. Deploy the migration `20261111090000`, then the application, **with the flag unset**. Submit one synthetic
   applicant: the receipt must still read "Nicht erhoben" (schema `/1`).
4. Activate in the database, as the database owner:
   ```sql
   select public.enable_submission_network_evidence(
     '<privacy notice version>', '<approval reference>', '<retention decision>', '<viewers decision>', true);
   ```
5. Set `SUBMISSION_NETWORK_EVIDENCE_ENABLED=true` in the application's env file and restart the service.
6. Submit one synthetic applicant from a known network: the receipt shows the address, "vom Server aufgezeichnet",
   the User-Agent as "vom Browser selbst angegeben", and the "belegen nicht die Identität" note.

## Rollback

* Stop collecting immediately (no deploy): `select public.disable_submission_network_evidence('<reason>');`
  and/or unset the flag and restart. New submissions are `/1` again.
* Snapshots already recorded as `/2` are immutable evidence and stay. **Do not roll the application back to a build
  that predates this change while `/2` snapshots exist**: that reader only accepts `/1`, so their receipts would
  fail with `snapshot_integrity` until the application is upgraded again. Disable collection first if a rollback
  is unavoidable; no data is lost.
* The migration itself is additive and is not reverted.

## Tests

* Database (`tests/integration/database/submission-network-evidence.test.ts`): inactive = unchanged `/1`; activation
  requires every approval and a registered version; no application role can activate or build; activation record
  append-only; collected `/2` with valid hash; IPv4/IPv6 canonical form; every invalid-address class;
  User-Agent bounds, control characters, empty; collection only for the named privacy version; legacy never
  collects; `/1` rows untouched; schema check admits `/1` and `/2` only.
* Application (`tests/unit/applicants/network-evidence.test.ts`, `submit-review-action-network.test.ts`,
  `submit-applicant-onboarding-network.test.ts`): header extraction, `X-Forwarded-For` ignored, flag default off,
  form values can never become evidence, no logging.
* Receipt (`tests/unit/receipt/network-evidence-render.test.ts`): `/1` unchanged; collected / unavailable /
  not collected are distinct; identity disclaimer; determinism; schema/status mismatch refused.
