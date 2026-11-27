# BRANCH-01: Hamburg rollout

Goal: Hamburg is technically available in production as an empty branch. Nothing about the five existing
branches changes. Every production step is run by the owner and needs explicit approval.

Every command below runs on the self-hosted Ubuntu server (Docker Supabase, nginx, systemd), the only production
system. Vercel builds pull request previews and checks only; its "Production" record for `main` is not the
production system, and a merge does not update the server. This release changes no Vercel or hosting configuration.

`<MERGE_SHA>` is the approved merge commit on `main`.

## What the release contains

| Part | Content |
|---|---|
| `20261204090000_branch_hamburg.sql` | `alter type public.branch_enum add value 'Hamburg'` |
| `20261204091000_form_catalog_2026_12_04_v5.sql` | Seeds catalog v5 (v4 plus the Hamburg option). v1 to v4 untouched |
| Application | Hamburg in `BRANCH_VALUES`, catalog v5 current, notification recipient `hamburg@power-people.eu` |

Not part of it: Zvoove office mapping, accounts, mailbox verification, handling of existing Zvoove candidates,
timers, environment or nginx settings.

SHA-256:

```
55fb541bb2726a589123dea21d3a77fabc0825687a63887b3a6353dae9032c91  20261204090000_branch_hamburg.sql
fdb7ccbef15506b3f6d45ed611b663ec2ad06d6e7117a6f6cb96bd9e9ecadf10  20261204091000_form_catalog_2026_12_04_v5.sql
```

## Behaviour of the empty branch

- Applicants **can choose Hamburg** in the public onboarding as soon as the new application runs. There is no
  Hamburg Office or Lohn account, so such an applicant is visible only to an Administrator. Run the query in step R7 until the accounts exist.
- Such an applicant has no Zvoove link and cannot be exported to Zvoove (the same as any self-registered applicant).
- Automatic discovery polls only the offices in `zvoove_office_branches`. With no Hamburg row, no Hamburg candidate
  is listed, imported or invited. The discovery timer is not touched.
- NOTIF-01, if live, sends to the Hamburg mailbox only when a Lohn user rejects a document of a Hamburg applicant,
  which needs a Hamburg Lohn account.

## Order with the other tasks

Confirmed order: SEC-01 A (PR 189), ADM-01 (PR 187), BRANCH-01 (PR 191), NOTIF-01 (PR 190).

| Task | Migrations | State on 2026-11-27 and relation to BRANCH-01 |
|---|---|---|
| LCM-01 (PR 188) | `20261130000000` | Applied. Unchanged by this release. Do not deploy before its 2026-11-30 03:30 UTC archive run is verified |
| SEC-01 A (PR 189) | `20261201090000` | Merged, reported applied. Independent (four functions only) |
| ADM-01 (PR 187) | `20261129090000` | Merged (`d01451a`), **not yet reported applied**. Its release must be complete before any step below: its checks fingerprint all enum labels and count migration files |
| BRANCH-01 (PR 191) | `20261204090000`, `20261204091000` | This release |
| NOTIF-01 (PR 190) | `20261203090000` | After BRANCH-01. It keeps the six-entry `lib/config/branch-notification-recipients.ts` |
| SEC-01 B | `20261202090000` | Independent |

A build of a newer commit contains **everything** merged since the server's checkout: every migration listed by step
R2 must already be applied, or be applied in R5, before the build is restarted.

## Steps

### R1. State before (read-only)

```bash
cd /home/cedric/powerpeople-onboarding && git rev-parse HEAD && git --no-optional-locks status --porcelain | head -n 20 && systemctl is-active powerpeople-onboarding.service powerpeople-zvoove-discovery.timer
```

```bash
docker exec -i -e PGOPTIONS='-c default_transaction_read_only=on' supabase-db psql -U postgres -d postgres -X -P pager=off -v ON_ERROR_STOP=1 <<'SQL'
select string_agg(enumlabel, ',' order by enumsortorder) as branches from pg_enum where enumtypid = 'public.branch_enum'::regtype;
select count(*) as adm01_columns from information_schema.columns where table_schema = 'public' and table_name = 'office_users' and column_name in ('role', 'deactivated_at');
select form_version, legacy_bound from public.onboarding_form_versions order by form_version;
select zvoove_office_id, branch from public.zvoove_office_branches order by 1;
select started_at, continuity, outcome from public.zvoove_discovery_sweeps order by started_at desc limit 3;
SQL
```

Expected: five branches without Hamburg; `adm01_columns` is `2`; v1 to v4; no Hamburg mapping; recent sweeps
successful. The checkout contains the ADM-01 merge:

```bash
cd /home/cedric/powerpeople-onboarding && git merge-base --is-ancestor d01451a87d62cbaced0d58772112069b03134b9c HEAD && echo 'ADM-01 CHECKED OUT' || echo 'STOP'
```

Stop if the ADM-01 release is not complete. Note the checkout SHA as `<PREVIOUS_SHA>`.

### R2. Fetch and list what the build would bring (changes no file in the checkout)

```bash
cd /home/cedric/powerpeople-onboarding && git fetch origin && git diff --name-status HEAD <MERGE_SHA> -- supabase/migrations package.json package-lock.json
```

Stop if a listed migration other than the two above has not been applied yet.

### R3. Extract and check the two files

```bash
cd /home/cedric/powerpeople-onboarding && mkdir -p -m 700 ~/backups/branch01-files && for f in 20261204090000_branch_hamburg.sql 20261204091000_form_catalog_2026_12_04_v5.sql; do git show "<MERGE_SHA>:supabase/migrations/$f" > ~/backups/branch01-files/$f; done && (cd ~/backups/branch01-files && sha256sum *.sql)
```

Compare with the checksums above.

### R4. Backup

```bash
TS=$(date -u +%Y%m%dT%H%M%SZ); D=~/backups/pp-before-branch01-$TS; mkdir -p -m 700 "$D" && docker exec supabase-db pg_dump -U postgres -Fc postgres > "$D/full.dump" && ( cd "$D" && sha256sum full.dump > full.dump.sha256 && sha256sum -c full.dump.sha256 ) && docker exec -i supabase-db pg_restore --list < "$D/full.dump" | wc -l
```

Expected: `full.dump: OK` and a non-zero count.

### R5. Apply the migrations (approval required)

Two separate transactions, in this order, once each. There is no migration ledger; do not create one and do not use
`supabase db push`. Both are safe with the running application.

```bash
docker exec -i supabase-db psql -U postgres -d postgres -X -1 -v ON_ERROR_STOP=1 < ~/backups/branch01-files/20261204090000_branch_hamburg.sql
```

```bash
docker exec -i supabase-db psql -U postgres -d postgres -X -1 -v ON_ERROR_STOP=1 < ~/backups/branch01-files/20261204091000_form_catalog_2026_12_04_v5.sql
```

A second run of either file fails and changes nothing.

### R6. Deploy (approval required)

```bash
cd /home/cedric/powerpeople-onboarding && git checkout --detach <MERGE_SHA>
```

Only if R2 listed `package.json` or `package-lock.json`:

```bash
cd /home/cedric/powerpeople-onboarding && npm ci
```

```bash
cd /home/cedric/powerpeople-onboarding && npm run build
```

Do not restart if the build fails.

```bash
sudo systemctl restart powerpeople-onboarding.service && systemctl is-active powerpeople-onboarding.service
```

An applicant who had the review page open is asked to reload (catalog version check).

### R7. Verify (read-only)

```bash
systemctl is-active powerpeople-zvoove-discovery.timer && systemctl list-timers 'powerpeople-*' --no-pager
```

```bash
docker exec -i -e PGOPTIONS='-c default_transaction_read_only=on' supabase-db psql -U postgres -d postgres -X -P pager=off -v ON_ERROR_STOP=1 <<'SQL'
select string_agg(enumlabel, ',' order by enumsortorder) as branches from pg_enum where enumtypid = 'public.branch_enum'::regtype;
select form_version from public.onboarding_form_versions order by form_version;
select count(*) as hamburg_mappings from public.zvoove_office_branches where branch = 'Hamburg';
select started_at, continuity, outcome, failure_code from public.zvoove_discovery_sweeps order by started_at desc limit 5;
select a.status, count(*) as hamburg_applicants from public.applicants a join public.applicant_profiles p on p.applicant_id = a.id where p.branch = 'Hamburg' group by a.status;
SQL
```

Expected: six branches ending in Hamburg; v1 to v5; `0` mappings; new sweeps `healthy` and successful; no Hamburg
applicants. Then in the browser: sign in with an existing Office and an existing Lohn account (unchanged lists); the
Standort list of the onboarding form offers six branches; the Administrator, if provisioned, can select Hamburg and
sees empty lists.

## Rollback

Only while the last query of R7 returns no row. Check it first.

```bash
cd /home/cedric/powerpeople-onboarding && git checkout --detach <PREVIOUS_SHA> && npm run build && sudo systemctl restart powerpeople-onboarding.service
```

Run `npm ci` before the build if R6 did. Leave both migrations in place: PostgreSQL cannot drop an enum value, and
the previous application ignores both. Once Hamburg applicants or accounts exist, fix forward instead.

## Deferred: operational activation (separate approval)

1. Zvoove office ID and API access (commands below).
2. Hamburg Office and Lohn accounts. One account has exactly one branch.
3. Confirm that hamburg@power-people.eu exists and is monitored.
4. Decide what happens to candidates already waiting in Zvoove, and to anyone registered under another branch.
5. Mapping row. **Do not insert it before the point below is decided.** With discovery running normally, the first
   sweep after the insert imports and invites unknown Hamburg candidates created since the previous day. The discovery
   timer is to stay running, so activation needs an agreed way to hold those first candidates for Office release.
   Nothing in this release adds one.

### Identify the office ID and verify access (read-only)

Take a candidate that Zvoove itself shows as belonging to Hamburg. Each command makes one GET request, changes
nothing and prints no personal data. Run on the server.

```bash
cd /home/cedric/powerpeople-onboarding && read -r -p 'Hamburg candidate id: ' cid && key="$(sed -n 's/^ZVOOVE_API_KEY=//p' .env.local | tail -n 1 | tr -d "\r\"'")" && curl -fsS --max-time 30 -H @<(printf 'Authorization: Bearer %s\n' "$key") "https://api.zvoove.cloud/temp-staffing-de/v3/candidates/$cid" | python3 -I -c 'import json,sys; print("officeId:", json.load(sys.stdin).get("officeId"))'; unset key
```

```bash
cd /home/cedric/powerpeople-onboarding && read -r -p 'Office id: ' oid && key="$(sed -n 's/^ZVOOVE_API_KEY=//p' .env.local | tail -n 1 | tr -d "\r\"'")" && curl -fsS --max-time 30 -H @<(printf 'Authorization: Bearer %s\n' "$key") "https://api.zvoove.cloud/temp-staffing-de/v1/candidates?OfficeIds=$oid&Statuses=Applicant&CreatedAfter=$(date -d '30 days ago' +%F)" | python3 -I -c 'import json,sys; d=json.load(sys.stdin); print("listed:", len(d), "officeIds:", sorted({c.get("officeId") for c in d}, key=str))'; unset key
```

Accept an ID only if both agree, it is not mapped to another branch and the Zvoove administration or a second Hamburg
record confirms it. An HTTP 403 or 404 means the key's tenant access must be clarified first (the key is documented
as scoped to "Hub Mannheim").
