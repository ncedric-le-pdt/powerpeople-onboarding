# Provisioning an Administrator account

For owner approval. Requires M1 and the new application (`rollout.md`, state D). No production account was created. Step 2 (SQL) was rehearsed on a local database: it creates an Administrator for a new id and leaves an existing Office account unchanged. Step 1 (Auth API) has **not** been rehearsed: run it once against a local stack before production.

Rules: one named person per account; a new e-mail address that is not an Office or Lohn account; a unique generated password kept in a password manager; no credential in the repository, a ticket, a chat or shell history.

## 1. Create the sign-in

On the server, in an interactive `bash` shell. `SUPABASE_URL` and `SUPABASE_SECRET_KEY` come from the protected environment file. The password and the key are passed through standard input and a process substitution, not as command arguments.

```bash
read -r -p 'E-mail: ' ADMIN_EMAIL
read -r -s -p 'Password: ' ADMIN_PASSWORD; echo
ADMIN_EMAIL="$ADMIN_EMAIL" ADMIN_PASSWORD="$ADMIN_PASSWORD" python3 -I -c 'import json,os; print(json.dumps({"email": os.environ["ADMIN_EMAIL"], "password": os.environ["ADMIN_PASSWORD"], "email_confirm": True}))' |
  curl --fail-with-body -sS "$SUPABASE_URL/auth/v1/admin/users" -H @<(printf 'apikey: %s\nAuthorization: Bearer %s\nContent-Type: application/json\n' "$SUPABASE_SECRET_KEY" "$SUPABASE_SECRET_KEY") --data-binary @-
unset ADMIN_PASSWORD
```

Note the returned user `id`.

## 2. Grant the role (database owner only)

The application key cannot do this. Run in `psql -X -v ON_ERROR_STOP=1 -v admin_id=<id>`, entering the display name when asked:

```sql
\prompt 'Full name: ' admin_name
begin;
insert into public.office_users (id, full_name, role, branch)
select :'admin_id'::uuid, :'admin_name', 'admin', null
where not exists (select 1 from public.office_users o where o.id = :'admin_id'::uuid)
  and not exists (select 1 from public.lohn_users l where l.id = :'admin_id'::uuid);
select role, branch, deactivated_at from public.office_users where id = :'admin_id'::uuid;
commit;
```

Expected: `INSERT 0 1` and one row `admin`, empty, empty. An existing Office account is never converted.

## 3. Verify

Sign in at `/office/login`, choose a branch, check the header selector, sign out.

## Deactivate

```sql
update public.office_users set deactivated_at = now() where id = :'admin_id'::uuid and role = 'admin';
```

Takes effect on the next request. Also ban or reset the Auth user if the credential may be compromised.
