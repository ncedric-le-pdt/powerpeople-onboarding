-- Add Hamburg as the sixth PowerPeople branch.
--
-- This migration contains only the new enum value: PostgreSQL does not allow
-- a new value to be used in the transaction that adds it. It is appended at
-- the end, matching the order of BRANCH_VALUES (lib/data/branches.ts).
-- Additive: no row, function, policy or grant changes, and the previous
-- application keeps working.
--
-- No Zvoove office is mapped to Hamburg here. The mapping is a separate,
-- separately approved operational step (docs/branch-01/runbook.md).
--
-- PostgreSQL cannot drop an enum value, so there is no reverse migration.

alter type public.branch_enum add value 'Hamburg';
