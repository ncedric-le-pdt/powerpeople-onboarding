# Questionnaire update: rollout, controlled gate activation, rollback

Covers: the Steuer-ID follow-up question, catalog v4, the revised "Üben Sie aktuell eine Nebenbeschäftigung aus?"
question and its reconfirmation. Everything below is **local-verified only**; nothing has been applied to production.

## What ships

| File | Role |
|---|---|
| `supabase/migrations/20261105090000_tax_id_provided_to_other_employer.sql` | **Stage 1 – compatibility.** Two nullable columns, new optional RPC parameters, read models, tolerant staff tax save. **No submission gate.** Safe for the previous application version. |
| `supabase/migrations/20261105100000_form_catalog_2026_11_05_v4.sql` | Seeds catalog v4 (v1–v3 untouched). Needed *before* the new application, which submits with the v4 hash. |
| `supabase/migrations/20261105110000_questionnaire_submit_gates.sql` | **Stage 2 – gate activation.** The database-side submission gates. |
| `docs/questionnaire-rollout/revert-submit-gates.sql` | Hand-run revert of stage 2 (not a migration). |
| `lib/applicants/submission-guard.ts` | Application-side twin of the gates: active the moment the new application is live. |

The two columns are never backfilled: `tax_id_provided_to_other_employer` (NULL = unanswered, never Nein) and
`secondary_employment_confirmed_at` (NULL = the stored answer was given under the earlier wording).

## Rule set (what a first submission needs afterwards)

1. The Steuer-ID follow-up question is answered (Ja or Nein) – independent of whether a Steuer-ID was entered.
2. A stored Nebenbeschäftigung **Ja** has a confirmation marker, i.e. the applicant answered the revised question. **Nein** never needs it.

Already-submitted applicants are never re-evaluated (the `submitted` replay returns before both checks). Their old Ja
answers stay as stored and are shown to Office/Lohn as "Ja (frühere Fragestellung, nicht bestätigt)".

## Why a staged activation (and why the interval is not assumed harmless)

There are three intervals. Each is covered differently:

| Interval | Old app live | New app live | Gate in DB | What can be submitted |
|---|---|---|---|---|
| A. after stage 1, before the new app is running | yes | no | no | **Anything** – the old application knows neither question. This is the only unprotected interval; see "Closing interval A". |
| B. new app live, stage 2 not yet applied | no | yes | no | **Protected by the application**: `submitApplicantOnboarding` calls `findApplicationGateRefusal` first and refuses an in-progress applicant with an unanswered tax question or an unconfirmed old Ja *before* any database call. The Review page also disables Absenden. |
| C. stage 2 applied | no | yes | yes | Protected twice (application + database authority). |

The guard **fails closed**: if it cannot read what it needs for an applicant it cannot rule out as already submitted (the status read
fails or throws, the Supabase client cannot be created, or either draft read fails) it refuses the first submission with the
generic, retryable error and calls no submission RPC. Only a *verified* submitted/completed/archived status keeps the idempotent
replay, and a missing applicant is left to the database (P0002).

Interval B is therefore safe by construction – that is the purpose of the application-side check – and stage 2 only adds
the database as the final authority (and protects against any other caller of the RPC).

### Closing interval A

Interval A lasts from the end of stage 1 until the new process serves requests (build + restart: minutes). Nothing in
code can close it without a maintenance mechanism, which this change deliberately does **not** add (needs approval).
Options, in increasing strength:

1. **Do stage 1 and the deploy back to back** and keep the interval short (default).
2. **Pre-build**: run `npm ci && npm run build` on the server *before* stage 1 so that only `systemctl restart` remains inside the interval (seconds).
3. *(needs approval)* `systemctl stop powerpeople-onboarding.service` before stage 1 and `start` after the new build – applicants see the existing downtime page for the duration, nothing can be submitted. No code or nginx change required.

Whatever is chosen, run the **audit query** below afterwards. Affected records are not invalid: they keep NULL like all
historical records, and staff can set the answer through Bearbeiten.

## Controlled procedure

0. **Preflight** (read-only): production backup / restore point confirmed; `origin/main` contains this change; CI green.
   Count who is affected, for the decision whether to announce it:
   ```sql
   -- in-progress applicants who will have to answer something once the gates are on
   select
     count(*) filter (where p.iban is not null and p.tax_id_provided_to_other_employer is null)  as bank_step_saved_question_missing,
     count(*) filter (where p.has_secondary_employment is true)                                  as old_ja_to_reconfirm
   from public.applicants a join public.applicant_profiles p on p.applicant_id = a.id
   where a.status = 'in_progress';
   ```
1. *(optional, see "Closing interval A")* pre-build the new application on the server.
2. **Stage 1**: apply `20261105090000` and `20261105100000` (forward-only). Verify (service role):
   ```sql
   select count(*) from public.applicant_profiles
    where tax_id_provided_to_other_employer is not null or secondary_employment_confirmed_at is not null;   -- 0 (nothing backfilled)
   select form_version from public.onboarding_form_versions order by 1;                                     -- v1, v2, v3, v4
   select count(*) from pg_proc where pronamespace = 'public'::regnamespace and proname in ('update_bank_details','update_employment_v2'); -- 2 (one overload each)
   ```
3. **Deploy the application** (`git pull`, `npm ci`, `npm run build`, restart). Record the restart time as `T_deploy`.
4. **Health checks** with the new application and the gates still OFF in the database:
   - a test applicant: bank step shows the question unanswered; saving without an answer is refused; Ja/Nein save and restore;
   - an old-Ja test applicant: the Employment step shows the notice and no preselection; Review blocks Absenden until answered;
   - Office and Lohn applicant pages render; a historical submitted applicant with an old Ja shows the "frühere Fragestellung" note;
   - staff Bearbeiten → Steuer saves.
5. **Audit interval A** (submissions that slipped through between stage 1 and `T_deploy`; set the two timestamps):
   ```sql
   select a.id, s.submitted_at,
          p.tax_id_provided_to_other_employer is null as tax_answer_missing,
          (p.has_secondary_employment and p.secondary_employment_confirmed_at is null) as old_ja
   from public.applicant_submissions s
   join public.applicants a on a.id = s.applicant_id
   join public.applicant_profiles p on p.applicant_id = s.applicant_id
   where s.submitted_at between :stage1_applied_at and :t_deploy
     and (p.tax_id_provided_to_other_employer is null or (p.has_secondary_employment and p.secondary_employment_confirmed_at is null));
   ```
6. **Stage 2**: apply `20261105110000_questionnaire_submit_gates.sql`. No data changes; takes effect immediately.
7. **Verify the gates**: a test applicant without the tax answer is refused at Absenden (message points to the bank step); an old-Ja test
   applicant is sent back to Beschäftigung; a new, complete applicant submits; a historical submitted applicant still opens.

Stale browser tabs rendered before the restart may report a generic error on the first action after the deploy (existing
characteristic of server actions); a reload shows the current form. Pages rendered with catalog v3 remain submittable (v3 stays in the registry).

**Stale employment forms never confirm.** The revised Employment form sends a wording marker
(`SECONDARY_QUESTION_VERSION`) with every save; `saveEmploymentAction` confirms the Nebenbeschäftigung answer only when the
marker matches exactly and the full employment validation passed. A tab rendered before the deploy cannot send it (and Next.js
does not guarantee that server-action IDs change between builds), so its save is stored but never sets
`secondary_employment_confirmed_at`: an old Ja stays unconfirmed, Review blocks Absenden, and the database gate refuses the
submission. The same save clears an earlier confirmation, i.e. the safe direction (the applicant is asked once more).

## Compatibility matrix (verified by `tests/upgrade/tax-id-other-employer/run.sh`)

| | Old app + stage 1 | New app + stage 1 | New app + stage 2 | Old app + stage 2 |
|---|---|---|---|---|
| bank step save | works, keeps stored answer | works | works | works, keeps stored answer |
| employment step save | works, **does not confirm**, clears marker | works, confirms | works | works, does not confirm |
| submission | works (no gate yet) | blocked by the application until answered | blocked | **blocked** (gate) – see rollback |
| staff Steuer edit | works (answer key optional) | works | works | works |
| Office / Lohn pages | work (extra columns ignored) | work | work | work |

New app *before* stage 1 is **not** supported (missing column/parameter) – the order above is mandatory.

## Rollback

All migrations are forward-only and additive; there is no data to restore.

* **Gates only** (applicants cannot submit, or the old application must come back): run
  `psql -1 -f docs/questionnaire-rollout/revert-submit-gates.sql` on the database. Immediate, no data change. The new application keeps
  refusing incomplete first submissions on its own (`submission-guard.ts`); to lift that as well, roll the application back.
* **Application**: the previous version works against stage 1 (table above). If stage 2 is active, revert the gates first, otherwise the old application cannot submit.
* **Stage 1 / catalog v4**: keep. Dropping the columns or the v4 row is neither needed nor recommended (v4 may already be referenced by snapshots; an immutable registry row must not be deleted).
* Re-activation after a revert: re-apply the gate migration's two function bodies (`psql -1 -f supabase/migrations/20261105110000_questionnaire_submit_gates.sql`).
