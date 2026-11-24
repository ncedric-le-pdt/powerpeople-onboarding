# Lohn Löschprüfung: controlled deletion (design for approval, nothing implemented)

Status: proposal. No deletion code, migration or UI exists for this. Parts A to C of the Lohn Archiv (read views, detail view,
shared components) are separate and contain no state-changing action.

## 1. What already exists

| Piece | State |
|---|---|
| `internal_retention_deletion_gate(applicant_id)` | Exists (Lifecycle V2). Returns `permitted` only if: archived, stage `deletion_review`, no open retention review, no active hold, no export in flight, a retention handoff row exists, **and** `retention_deletion_enabled = 'true'`. Today it always answers `deletion_not_authorized`. Nothing calls it. |
| `retention_handoff_enabled` / `retention_deletion_enabled` | Both `false` in production. Not touched by this work. Note the dependency: without handoff rows the gate answers `no_handoff`, so deletion needs **both** flags. |
| `delete_applicant_after_storage_cleanup(applicant_id)` + `lib/receipt/receipt-erasure.ts` (`eraseApplicantWithStorage`) | Exists (EIN-02), service role only, **wired to no route, action or job**. Removes receipt and document storage objects first, then calls the RPC, which refuses while those objects remain and then runs `delete from applicants` (cascade). Blocks on Zvoove export evidence (FK RESTRICT). |
| Lohn UI | Löschprüfung is read-only. The existing bulk "Löschen" button in Office is permanently disabled and wired to nothing. |

So there is a deletion primitive, but it is not a deletion workflow. It is not a safe basis for a user-facing action as it stands.

## 2. Gaps (why `delete from applicants` is not enough)

1. **No eligibility check.** The primitive ignores the Lifecycle V2 gate, the stage, holds and open reviews.
2. **No audit evidence.** Every `applicant_*` event table cascades away with the applicant (archive events, workflow events, access events,
   export history, Lohn completions, receipts, submissions). After deletion nothing would prove who deleted what, when and on which basis.
3. **Not atomic across storage and database.** Storage is purged first, the database delete second. A failure in between leaves an applicant
   whose files are gone but whose rows remain, with no recorded state and no recovery path.
4. **No concurrency guard.** Between the gate check and the delete, Office can restore the applicant (`office_restore_applicant`) or a
   background job can act. Storage removal happens outside any transaction.
5. **Incomplete storage coverage.** Only `applicant-documents` and `submission-receipts` are handled. `belehrung-completion-documents`
   also holds per-applicant PDFs. (`belehrung-videos` is shared content, not applicant data.)
6. **Foreign keys that block (or must be decided):**
   - `RESTRICT`: Zvoove document export evidence (`applicant_zvoove_document_exports`, `applicant_zvoove_document_export_sources`,
     combined-permit export links), and 9 Belehrung tables (`applicant_belehrungen`, `belehrung_cycles`, `belehrung_submissions`,
     `belehrung_completion_documents`, `belehrung_completion_exports`, `belehrung_osh_exports`, `belehrung_osh_manual_events`,
     `belehrung_invitation_emails`, `belehrung_invitation_events`).
   - `NO ACTION`: `zvoove_inbound_candidates.applicant_id`. Every Zvoove-imported applicant has one, so the current RPC fails for them.
     A plain delete would also let discovery re-import the same candidate. `applicant_onboarding_suppressions` is the existing mechanism for that.
7. **No Lohn authorization model for destructive rights.** Every Lohn user can read; nothing distinguishes who may delete.
8. **External systems.** The Zvoove record (candidate, Personalnummer, transferred PDFs) is outside this database. Deleting there is a
   Zvoove write and out of scope.
9. **Retention periods.** The code base deliberately defines none ("no retention period is invented"). Payroll-relevant documents may carry
   statutory retention; that is a business/legal decision this design cannot make.

## 3. Proposed minimal design

Principle: **forward-only, recorded, resumable.** One applicant per action. No bulk. No automatic execution. No new timer.

### 3.1 Authorization
- New column `lohn_users.can_execute_deletion boolean not null default false`. Only a service-role operation (migration or admin script) can grant it;
  nobody gets it by default. Existing Lohn users keep read-only access.
- Every step is a `lohn_*` SECURITY DEFINER RPC taking `p_lohn_user_id`; the database resolves the branch (`internal_lohn_user_branch`),
  checks `can_execute_deletion` and that the applicant is in that branch (42501 / P0002 otherwise). Server actions re-verify the Lohn
  session; the client sends no branch and no user id. No Office function is reachable from Lohn.

### 3.2 Audit record (survives the deletion)
New table `applicant_deletion_requests`, **no foreign key to `applicants`** (so it survives the cascade), no applicant PII:
`id`, `applicant_id` (uuid only), `branch`, `status`, `requested_by` (Lohn user id) and `requested_by_name` (staff, snapshot),
`eligibility_snapshot jsonb` (gate verdict, stage, archived_at, retention assessment, holds = 0, open issues = 0, counts of documents,
receipts, exports, Belehrung records), `confirmation_text`, timestamps per step, `removed_counts jsonb`, `error_code`.
Immutable once `completed` (guard trigger like the receipt rollout table); unique partial index allows one open request per applicant.

### 3.3 Steps (each idempotent)
1. **Begin** (`lohn_begin_applicant_deletion`): in one transaction lock the archive row `FOR UPDATE`, run `internal_retention_deletion_gate`,
   plus the added checks of 3.4. If not permitted: nothing is written and the reason is returned. Otherwise insert the request
   (`authorized`) with the snapshot. While a request is open, `office_restore_applicant` and the lifecycle routing refuse this applicant
   (small guard added to those two functions; this is the only change to existing Office behavior).
2. **Purge storage** (server): list objects from the database (`applicant_documents.storage_path`, `submission_receipts.storage_path`,
   `belehrung_completion_documents.storage_path`), remove them, record `storage_purged` with counts. Removing an already-missing object is a success.
   **This is the point of no return.** After it, restore is refused and the only valid direction is completion.
3. **Complete** (`lohn_complete_applicant_deletion`): in one transaction re-lock, **re-run the gate** (permission and eligibility are checked again at
   execution time), verify storage is clean (extending the existing check to the completion bucket), apply the retention decisions of 3.4,
   `delete from applicants`, mark the request `completed` with counts.
4. **Failure and recovery:** a failure leaves the request `failed` / `storage_purged` and the applicant in Löschprüfung with a visible
   "Löschung unterbrochen" state for Lohn (and a note for Office). `lohn_resume_applicant_deletion` re-runs steps 2 and 3 (idempotent).
   A health query lists requests not `completed` after 15 minutes; no automatic retry job is added (no new timer).

### 3.4 Retention and blockers (needs your decision, section 5)
Gate additions, all fail-closed and reported to the user by reason:
- Zvoove export evidence: either (A) removed on completion with its counts kept in the audit record, or (B) kept, which means only never-exported applicants can ever be deleted.
- Belehrung records: blocks by default (`belehrung_records_present`) until a retention decision exists.
- `zvoove_inbound_candidates`: `applicant_id` is set to null and the candidate is suppressed so discovery cannot re-import it. No Zvoove write.
- Optional `retention_min_days` setting (default: none, as today) checked by the gate once the business defines a period.

### 3.5 Lohn UI (reusing the shared Löschprüfung components)
- A row action and a detail-page action "Prüfen und löschen", visible only with `can_execute_deletion`; otherwise a short reason.
- A dialog shows the cross-check (the same facts as the detail view: no open items, no hold, no export in flight, review history), exactly what will be removed
  (documents, receipts, exports, Belehrung records by count) and what remains (the audit record, the Zvoove record). The user types a confirmation phrase
  that includes the applicant's surname. Single applicant only; the existing disabled bulk bar stays disabled. The action sends only the applicant id and the phrase.
- The button is disabled with the gate's reason whenever the gate does not permit (today always, because the flag is off).

### 3.6 Rollout and safety
- Ships dark: `retention_deletion_enabled` and `retention_handoff_enabled` stay `false`. Setting them is a separate, explicitly approved step; setting
  `retention_deletion_enabled` back to `false` is the kill switch (the begin step refuses; an already begun deletion can still be completed or resumed).
- Migrations are additive. No production data is touched by deploying them.
- **No real deletion during development or testing.** Tests run against a throwaway local database with synthetic applicants only (see question 4).

## 4. Tests that would accompany it
Branch isolation; user without `can_execute_deletion`; Office user; wrong confirmation; each gate refusal (flag off, hold, open review, export in flight,
wrong stage, no handoff, Belehrung records, export evidence per decision); re-check at execution time (state changes between begin and complete);
restore refused during an open request; storage failure leaves a resumable request and no half-state; resume is idempotent; completed request is immutable
and holds no PII; no bulk path; no timer or job references the functions (static test like the existing systemd tests).

## 5. Decisions needed before any code
1. **Zvoove export evidence:** remove on completion (A) or keep and exclude exported applicants (B)? Most Löschprüfung applicants will be exported ones.
2. **Belehrung records:** block deletion, or define what may be removed?
3. **Retention period:** is there a statutory minimum (payroll documents, Belehrung proof) that the gate must enforce? Who defines it?
4. **Testing:** may integration tests delete **synthetic** applicants in the throwaway local database (flag toggled only there)? Without that, the delete path
   could only be tested up to, but not including, the final step.
5. **Who gets `can_execute_deletion`:** named Lohn users only, set by an admin script? Is a second approver required (four-eyes), or is one confirmed user enough?
6. **Documents in the cross-check:** the Lohn archive detail currently shows document types and statuses only, no file access. Is that enough evidence for the decision?
