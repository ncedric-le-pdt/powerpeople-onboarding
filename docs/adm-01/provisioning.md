# Provisioning an Administrator account

For owner approval. Requires M1 and the new application (`rollout.md`, state D). No production account was created. The script was rehearsed against an isolated local stack (`verification.md`).

Rules: one named person per account; a new e-mail address that is not an Office or Lohn account; a unique generated password kept in a password manager; no credential in the repository, a ticket, a chat or shell history.

## 1. Create the account (script)

On the server, in the deployed checkout, in an interactive terminal:

```bash
cd /home/cedric/powerpeople-onboarding && scripts/adm-01/provision-admin.sh
```

It asks for the e-mail address, the name and the password (twice, hidden). It then:

1. stops, creating nothing, if the migration is missing, the API address in `.env.local` is not the local gateway, an entry is empty, the passwords differ or the password is shorter than 16 characters;
2. creates the sign-in through the Auth API (an existing address is refused);
3. grants the role as database owner (`docker exec` into `supabase-db`; the application key cannot do this) and checks that the row is an active `admin` without a branch. An existing Office or Lohn account is never converted.

The application key is read from `.env.local`. Neither it nor the password appears in arguments, output or files. If step 3 fails, the script prints the id of the sign-in that was created without access; delete it before retrying.

## 2. Verify

Sign in at `/office/login`, choose a branch, check the header selector, sign out.

## Deactivate

```sql
update public.office_users set deactivated_at = now() where id = '<administrator user id>'::uuid and role = 'admin';
```

Takes effect on the next request. Also ban or reset the Auth user if the credential may be compromised.
