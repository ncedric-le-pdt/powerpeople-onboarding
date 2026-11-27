import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";

export type TestAdminUser = { userId: string; email: string; password: string; fullName: string };

/**
 * TEST ONLY. Idempotent Administrator fixture, keyed by email. The Auth user comes from the Admin API; the
 * office_users row is written through the database owner connection, because the application key deliberately
 * cannot create or change an Administrator (see 20261129090000_office_admin_role.sql). Remove it with
 * deleteTestOfficeUser (the row cascades with the Auth user).
 */
export async function ensureTestAdminUser(
  client: SupabaseClient,
  pool: Pool,
  options: { email: string; password: string; fullName?: string },
): Promise<TestAdminUser> {
  const fullName = options.fullName ?? "Test Administrator";
  const { data: list, error: listError } = await client.auth.admin.listUsers({ perPage: 1000 });
  if (listError) throw new Error(`Failed to list auth users: ${listError.message}`);

  let userId = list.users.find((user) => user.email === options.email)?.id;
  if (userId) {
    const { error } = await client.auth.admin.updateUserById(userId, { password: options.password });
    if (error) throw new Error(`Failed to reset the test administrator's password: ${error.message}`);
  } else {
    const { data, error } = await client.auth.admin.createUser({
      email: options.email,
      password: options.password,
      email_confirm: true,
    });
    if (error || !data.user) throw new Error(`Failed to create the test administrator: ${error?.message}`);
    userId = data.user.id;
  }

  await pool.query(
    `insert into public.office_users (id, full_name, role, branch) values ($1, $2, 'admin', null)
     on conflict (id) do update set full_name = excluded.full_name, deactivated_at = null`,
    [userId, fullName],
  );

  return { userId, email: options.email, password: options.password, fullName };
}

export async function setOfficeUserActive(pool: Pool, userId: string, active: boolean): Promise<void> {
  const result = await pool.query(
    `update public.office_users set deactivated_at = ${active ? "null" : "now()"} where id = $1`,
    [userId],
  );
  if (result.rowCount !== 1) throw new Error("setOfficeUserActive: expected exactly one office_users row");
}
