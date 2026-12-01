-- Synthetic applicants of the five earlier branches, present before the migrations run. LOCAL ONLY.
with branches(branch, n) as (
  values ('Mannheim', 1), ('Hannover', 2), ('Stuttgart', 3), ('Frankfurt', 4), ('Berlin', 5)
), created as (
  insert into public.applicants (email, phone, resume_token_hash, last_activity_at, first_activity_at)
  select 'upgrade-branch-' || n || '-' || gen_random_uuid() || '@example.invalid', '+49 30 000000' || n,
         md5(gen_random_uuid()::text), now(), now()
  from branches
  returning id, email
)
insert into public.applicant_profiles (applicant_id, first_name, last_name, branch)
select c.id, 'Upgrade', b.branch, b.branch::public.branch_enum
from created c join branches b on split_part(c.email, '-', 3) = b.n::text;
