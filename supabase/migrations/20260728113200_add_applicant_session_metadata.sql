-- Applicant session metadata: secure resume-link lookup, activity
-- tracking, and onboarding progress.
--
-- resume_token_id is a random public lookup identifier — not the secret
-- resume token itself, and not the token hash either. The raw secret
-- token must never be stored anywhere; its hash belongs in the existing
-- resume_token_hash column. This column is generated and populated by
-- application code, not by the database.
--
-- last_activity_at is set explicitly by application code and is
-- intentionally independent of the updated_at trigger: "the applicant
-- was active" and "this row changed" are different signals.

alter table public.applicants
  add column resume_token_id uuid,
  add column last_activity_at timestamptz,
  add column progress_percentage smallint not null default 0;

alter table public.applicants
  add constraint applicants_resume_token_id_key
    unique (resume_token_id);

alter table public.applicants
  add constraint applicants_progress_percentage_check
    check (progress_percentage between 0 and 100);
