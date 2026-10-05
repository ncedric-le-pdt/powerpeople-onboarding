-- Employment/Lohn feature package, T1 (database foundation), migration 1/3.
--
-- Adds the value 'working_student' ("Werkstudent") to current_status_enum.
--
-- This file deliberately contains nothing else. PostgreSQL does not let a
-- newly added enum value be USED until the transaction that added it has
-- committed, and a migration file runs as one unit. Everything that refers
-- to the value (the new columns' consumers and update_employment_v2) lives
-- in the following migration files, which therefore always run after this
-- value is committed.
--
-- Compatibility: purely additive. No existing row, function, or grant
-- changes, and the currently deployed application never writes this value
-- (it is not in its option list), so it keeps working unchanged.

alter type public.current_status_enum
  add value if not exists 'working_student' after 'employed';
