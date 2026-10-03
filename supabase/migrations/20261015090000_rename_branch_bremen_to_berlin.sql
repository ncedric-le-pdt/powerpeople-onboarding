-- Rename the PowerPeople branch "Bremen" to "Berlin".
--
-- Production held zero rows with 'Bremen' in every branch_enum column
-- (office_users, lohn_users, applicant_profiles, lohn_document_checks,
-- lohn_review_completions, zvoove_links, zvoove_office_branches), and no
-- function body, constraint, index, view or policy contains the literal,
-- so this is an unused label rename, not a data conversion.
--
-- RENAME VALUE keeps the type OID and the value's sort position: stored
-- rows reference the value by OID, so nothing is rewritten and every
-- function signature taking or returning branch_enum stays valid.
--
-- No Zvoove office mapping is added for Berlin; that is a separate
-- operational step once the real Zvoove office ID is known.
--
-- Rollback (manual, not part of the forward chain):
--   alter type public.branch_enum rename value 'Berlin' to 'Bremen';

alter type public.branch_enum rename value 'Bremen' to 'Berlin';
