import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool, PoolClient } from "pg";
import { randomUUID } from "node:crypto";
import { createTestAnonClient, createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import { deleteTestOfficeUser, ensureTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import { deleteTestLohnUser, ensureTestLohnUser, generateSyntheticLohnEmail } from "../../helpers/lohn-fixtures";
import { expectPermissionDenied, expectRpcError, expectRpcSuccess } from "../../helpers/rpc";
import {
  acquireClaim,
  callStaffUpdate,
  countEvents,
  createSubmittedApplicant,
  currentSectionValues,
  exportApplicant,
  finalizeClaim,
  getEditState,
  listChanges,
  markExportReady,
  saveSection,
} from "../../helpers/staff-edit-fixtures";

// Review round: erasure lifecycle of the history, lock behaviour against the
// export machinery (empirical blocking matrix + randomized stress), adversarial
// sensitive-value leakage, the surface through which IBAN / Steuer-ID leave the
// database, and the exact privilege matrix of every new object.

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

const IBAN_A = "DE89370400440532013000";
const IBAN_B = "DE02120300000000202051";
const TAX_A = "86095742719";
const TAX_B = "47036892816";
const SSN_A = "15070649C103";
const SECRETS = [IBAN_A, IBAN_B, TAX_A, TAX_B, SSN_A];

describe.skipIf(!hasIsolatedTestEnvironment)("Staff Bearbeiten — review round", { timeout: 180_000 }, () => {
  let client: SupabaseClient;
  let pool: Pool;
  const tracker = new TestApplicantTracker();
  const officeEmail = generateSyntheticOfficeEmail();
  const otherOfficeEmail = generateSyntheticOfficeEmail();
  const lohnEmail = generateSyntheticLohnEmail();
  let office: { userId: string; role: "office" };
  let otherBranchOffice: { userId: string; role: "office" };
  let lohn: { userId: string; role: "lohn" };

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    pool = createTestDatabasePool();
    office = { userId: (await ensureTestOfficeUser(client, { email: officeEmail, password: "Test-Password-1!", fullName: "Olga Office" })).userId, role: "office" };
    otherBranchOffice = {
      userId: (await ensureTestOfficeUser(client, { email: otherOfficeEmail, password: "Test-Password-1!", fullName: "Hanna Hannover", branch: "Hannover" })).userId,
      role: "office",
    };
    lohn = { userId: (await ensureTestLohnUser(client, { email: lohnEmail, password: "Lohn-Test-Password-1!", fullName: "Lena Lohn" })).userId, role: "lohn" };
  });

  afterEach(async () => {
    await tracker.cleanup(client, pool);
  });

  afterAll(async () => {
    await deleteTestOfficeUser(client, officeEmail);
    await deleteTestOfficeUser(client, otherOfficeEmail);
    await deleteTestLohnUser(client, lohnEmail);
    await pool.end();
  });

  const submitted = (options: { eu?: boolean; link?: boolean } = {}) => createSubmittedApplicant(client, tracker, options);

  async function waitUntilBlockedBehind(blockerPid: number, fn: string): Promise<void> {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const rows = (
        await pool.query(
          `select pid from pg_stat_activity where datname = current_database()
             and $1::int = any (pg_blocking_pids(pid)) and query ilike '%' || $2 || '%'`,
          [blockerPid, fn],
        )
      ).rows;
      if (rows.length > 0) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`no backend running ${fn} became blocked behind pid ${blockerPid}`);
  }

  // A second waiter on the same row queues behind the FIRST waiter (the row's heavyweight tuple
  // lock), not behind the transaction that holds it, so it is only provably "waiting on a lock".
  async function waitUntilWaitingOnLock(fn: string): Promise<void> {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const rows = (
        await pool.query(
          `select pid from pg_stat_activity where datname = current_database()
             and wait_event_type = 'Lock' and query ilike '%' || $1 || '%'`,
          [fn],
        )
      ).rows;
      if (rows.length > 0) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`no backend running ${fn} is waiting on a lock`);
  }

  async function openTx(): Promise<{ conn: PoolClient; pid: number }> {
    const conn = await pool.connect();
    await conn.query("begin");
    const { pid } = (await conn.query("select pg_backend_pid() as pid")).rows[0];
    return { conn, pid };
  }

  const EDIT_SQL = "select * from public.staff_update_applicant_profile($1::uuid, $2, $3::uuid, $4, $5::jsonb, $6::timestamptz)";

  /** The operation completes while the blocker is still open (no lock conflict). */
  async function completesWhileOpen<T>(start: () => PromiseLike<T>): Promise<T> {
    return Promise.race([
      Promise.resolve(start()),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("operation was blocked by the open transaction")), 6000)),
    ]);
  }

  // ---------------------------------------------------------------------
  // 1. Whole-applicant erasure lifecycle
  // ---------------------------------------------------------------------
  describe("audit lifecycle: FK chain, immutability, authorized erasure", () => {
    test("the exact FK definitions: applicants -> events -> fields, both ON DELETE CASCADE", async () => {
      const rows = (
        await pool.query(
          `select conrelid::regclass::text as tbl, pg_get_constraintdef(oid) as def
           from pg_constraint
           where contype = 'f' and conrelid in ('public.applicant_change_events'::regclass, 'public.applicant_change_event_fields'::regclass)
           order by 1`,
        )
      ).rows;
      expect(rows).toEqual([
        { tbl: "applicant_change_event_fields", def: "FOREIGN KEY (event_id) REFERENCES applicant_change_events(id) ON DELETE CASCADE" },
        { tbl: "applicant_change_events", def: "FOREIGN KEY (applicant_id) REFERENCES applicants(id) ON DELETE CASCADE" },
      ]);
    });

    async function seedHistory() {
      const id = await submitted();
      await saveSection(client, office, id, "address", { street: "Eins", city: "Mainz" }, pool);
      await saveSection(client, office, id, "personal", { last_name: "Zwei" }, pool);
      await saveSection(client, office, id, "bank", { iban: IBAN_B }, pool);
      return id;
    }

    test("A-D: individual events and field rows cannot be deleted, updated or truncated", async () => {
      const id = await seedHistory();
      const eventIds = (await pool.query("select id from public.applicant_change_events where applicant_id = $1", [id])).rows.map((r) => r.id);
      expect(eventIds).toHaveLength(3);
      await expect(pool.query("delete from public.applicant_change_events where id = $1", [eventIds[0]])).rejects.toThrow(/immutable/); // A
      await expect(pool.query("delete from public.applicant_change_event_fields where event_id = $1", [eventIds[0]])).rejects.toThrow(/immutable/); // B
      await expect(pool.query("update public.applicant_change_events set actor_name = 'x' where id = $1", [eventIds[0]])).rejects.toThrow(/immutable/); // C
      await expect(pool.query("update public.applicant_change_event_fields set field_key = 'city' where event_id = $1", [eventIds[0]])).rejects.toThrow(/immutable/); // C
      // D: events are referenced by the field rows, so PostgreSQL itself refuses a plain TRUNCATE; CASCADE reaches our trigger
      await expect(pool.query("truncate public.applicant_change_events")).rejects.toThrow(/cannot truncate a table referenced/);
      await expect(pool.query("truncate public.applicant_change_events cascade")).rejects.toThrow(/immutable/);
      await expect(pool.query("truncate public.applicant_change_event_fields")).rejects.toThrow(/immutable/); // D
      expect(await countEvents(pool, id)).toBe(3);
    });

    test("E-G: deleting the whole applicant removes every event and field row, leaves no orphan, and spares other applicants", async () => {
      const id = await seedHistory();
      const other = await submitted();
      await saveSection(client, office, other, "address", { street: "Bleibt" }, pool);
      const before = await pool.query(
        "select count(*)::int as n from public.applicant_change_event_fields f join public.applicant_change_events e on e.id = f.event_id where e.applicant_id = $1",
        [id],
      );
      expect(before.rows[0].n).toBeGreaterThanOrEqual(4);

      await pool.query("delete from public.applicants where id = $1", [id]);

      expect(await countEvents(pool, id)).toBe(0);
      const fieldsLeft = await pool.query(
        "select count(*)::int as n from public.applicant_change_event_fields f where not exists (select 1 from public.applicant_change_events e where e.id = f.event_id)",
      );
      expect(fieldsLeft.rows[0].n).toBe(0); // G: no orphans
      expect(await countEvents(pool, other)).toBe(1); // other applicant's history is untouched
      const otherFields = await pool.query(
        "select count(*)::int as n from public.applicant_change_event_fields f join public.applicant_change_events e on e.id = f.event_id where e.applicant_id = $1",
        [other],
      );
      expect(otherFields.rows[0].n).toBe(1);
    });

    test("F: the cascade works inside a transaction that also deletes other rows, and a rolled-back erasure keeps the history", async () => {
      const id = await seedHistory();
      const conn = await pool.connect();
      try {
        await conn.query("begin");
        await conn.query("delete from public.applicants where id = $1", [id]);
        await conn.query("rollback");
      } finally {
        conn.release();
      }
      expect(await countEvents(pool, id)).toBe(3);
      await pool.query("delete from public.applicants where id = $1", [id]);
      expect(await countEvents(pool, id)).toBe(0);
    });

    test("a direct delete cannot hide inside another trigger: nesting alone does not allow it while the parent exists", async () => {
      const id = await seedHistory();
      const conn = await pool.connect();
      try {
        await conn.query(`
          create function public.review_nested_delete_probe() returns trigger language plpgsql as $$
          begin
            delete from public.applicant_change_event_fields;
            delete from public.applicant_change_events;
            return new;
          end $$;
          create table public.review_nested_probe (x int);
          create trigger review_probe after insert on public.review_nested_probe
            for each row execute function public.review_nested_delete_probe();
        `);
        await expect(conn.query("insert into public.review_nested_probe values (1)")).rejects.toThrow(/immutable/);
        expect(await countEvents(pool, id)).toBe(3);
      } finally {
        await conn.query("drop table if exists public.review_nested_probe; drop function if exists public.review_nested_delete_probe();");
        conn.release();
      }
    });

    test("no application role can reach the erasure path: only the table owner can delete an applicant", async () => {
      const rows = await pool.query(
        `select has_table_privilege('service_role', 'public.applicants', 'DELETE') as service_role,
                has_table_privilege('authenticated', 'public.applicants', 'DELETE') as authenticated,
                has_table_privilege('anon', 'public.applicants', 'DELETE') as anon`,
      );
      expect(rows.rows[0]).toEqual({ service_role: false, authenticated: false, anon: false });
    });
  });

  // ---------------------------------------------------------------------
  // 2. Locking against the export machinery
  // ---------------------------------------------------------------------
  describe("lock behaviour (empirical blocking matrix)", () => {
    test("an open Office edit blocks: the initial export claim, a workflow transition, an applicant-side writer and a second edit; it does not block reads", async () => {
      const id = await submitted();
      await markExportReady(client, id, office.userId);
      const state = await getEditState(client, office.userId, "office", id);
      const values = { ...(await currentSectionValues(pool, id, "address")), street: "Gehalten" };

      const blocker = await openTx();
      try {
        const edit = await blocker.conn.query(EDIT_SQL, [office.userId, "office", id, "address", JSON.stringify(values), state.version]);
        expect(edit.rows[0].outcome).toBe("saved");

        // reads are never blocked (edit state, history)
        expect((await completesWhileOpen(() => getEditState(client, office.userId, "office", id))).version).toBeTruthy();
        expect(await completesWhileOpen(() => listChanges(client, office.userId, "office", id))).toEqual([]);

        // blocked: claim (zvoove_links), transition (workflow FOR SHARE vs FOR UPDATE), wizard writer (profile), second edit (profile)
        const claim = Promise.resolve(
          client.rpc("zvoove_export_acquire_claim", { p_applicant_id: id, p_office_branch: "Mannheim", p_office_user_id: office.userId, p_scope: "full" }),
        );
        await waitUntilBlockedBehind(blocker.pid, "zvoove_export_acquire_claim");
        const wizard = Promise.resolve(
          client.rpc("update_address", {
            p_applicant_id: id, p_street: "x", p_house_number: "1", p_address_addition: null, p_postal_code: "10115",
            p_city: "Berlin", p_country: "Deutschland", p_contact_phone: "+49 1",
          }),
        );
        await waitUntilBlockedBehind(blocker.pid, "update_address");
        const second = Promise.resolve(
          callStaffUpdate(client, { actorUserId: office.userId, role: "office", applicantId: id, section: "address", values, version: state.version }),
        );
        await waitUntilWaitingOnLock("staff_update_applicant_profile");
        await blocker.conn.query("commit");

        // after the edit committed: the claim is granted (the export will read the corrected data) ...
        expect(expectRpcSuccess(await claim) as unknown[]).toHaveLength(1);
        // ... the applicant writer is refused (T6/T7 unchanged) ...
        expectRpcError(await wizard, "P0003");
        // ... and the second edit sees the live claim (or a changed version) and writes nothing
        const secondResult = ((await second).data as Array<{ outcome: string }>)[0];
        expect(["blocked", "conflict"]).toContain(secondResult.outcome);
      } finally {
        blocker.conn.release();
      }
      expect((await currentSectionValues(pool, id, "address")).street).toBe("Gehalten");
      expect(await countEvents(pool, id)).toBe(1);
    });

    test("an open Lohn edit blocks Erledigt and a second Lohn edit, but not a documents_only claim", async () => {
      const id = await submitted();
      await exportApplicant(client, id, office.userId);
      const state = await getEditState(client, lohn.userId, "lohn", id);
      const values = { ...(await currentSectionValues(pool, id, "address")), city: "Lohn-Stadt" };

      const blocker = await openTx();
      try {
        const edit = await blocker.conn.query(EDIT_SQL, [lohn.userId, "lohn", id, "address", JSON.stringify(values), state.version]);
        expect(edit.rows[0].outcome).toBe("saved");

        const docsClaim = await completesWhileOpen(() =>
          client.rpc("zvoove_export_acquire_claim", { p_applicant_id: id, p_office_branch: "Mannheim", p_office_user_id: office.userId, p_scope: "documents_only" }),
        );
        expect((expectRpcSuccess(docsClaim) as unknown[]).length).toBe(1);

        const complete = Promise.resolve(client.rpc("lohn_complete_applicant_review", { p_lohn_user_id: lohn.userId, p_applicant_id: id }));
        await waitUntilBlockedBehind(blocker.pid, "lohn_complete_applicant_review");
        await blocker.conn.query("commit");
        expectRpcSuccess(await complete);
      } finally {
        blocker.conn.release();
      }
      expect(await countEvents(pool, id)).toBe(1);
    });

    test("interleaving 3: the claim is held while the Zvoove call is in progress; an Office edit in that window (live or stale) is refused and the claim is untouched", async () => {
      const id = await submitted();
      await markExportReady(client, id, office.userId);
      const token = await acquireClaim(client, id, office.userId);
      const version = (await pool.query("select updated_at::text as v from public.applicant_profiles where applicant_id = $1", [id])).rows[0].v;
      const values = { ...(await currentSectionValues(pool, id, "address")), street: "Während Zvoove-Aufruf" };
      const edit = () => callStaffUpdate(client, { actorUserId: office.userId, role: "office", applicantId: id, section: "address", values, version });

      expect(((await edit()).data as Array<{ block_reason: string }>)[0].block_reason).toBe("export_in_progress");
      await pool.query("update public.zvoove_links set export_claimed_at = now() - interval '1 hour' where applicant_id = $1", [id]);
      expect(((await edit()).data as Array<{ block_reason: string }>)[0].block_reason).toBe("export_claim_stale");

      const claim = await pool.query("select export_claim_token::text as t from public.zvoove_links where applicant_id = $1", [id]);
      expect(claim.rows[0].t).toBe(token);
      expect((await pool.query("select status from public.applicant_zvoove_export_attempts where applicant_id = $1", [id])).rows).toEqual([{ status: "pending" }]);
      expect((await currentSectionValues(pool, id, "address")).street).toBe("Musterstraße");
      // the original export process can still finalize its own claim, and then Office is locked
      await finalizeClaim(client, token, "success");
      expect(((await edit()).data as Array<{ block_reason: string }>)[0].block_reason).toBe("exported_locked");
    });

    test("randomized stress over every writer that touches profile / links / workflow: no deadlock, no serialization failure, invariants hold", async () => {
      const pre = await Promise.all([submitted(), submitted(), submitted()]);
      for (const id of pre) await markExportReady(client, id, office.userId);
      const exported = await Promise.all([submitted(), submitted()]);
      for (const id of exported) await exportApplicant(client, id, office.userId);

      const errorCodes: string[] = [];
      const note = <T extends { error: { code?: string } | null }>(r: T): T => {
        if (r.error?.code) errorCodes.push(r.error.code);
        return r;
      };
      const officeEdit = async (id: string, n: number) => {
        const state = await getEditState(client, office.userId, "office", id).catch(() => null);
        if (!state) return;
        const values = { ...(await currentSectionValues(pool, id, "address")), city: `Stress ${n}` };
        note(await callStaffUpdate(client, { actorUserId: office.userId, role: "office", applicantId: id, section: "address", values, version: state.version }));
      };
      const lohnEdit = async (id: string, n: number) => {
        const state = await getEditState(client, lohn.userId, "lohn", id);
        const values = { ...(await currentSectionValues(pool, id, "bank")), account_holder: `Halter ${n}` };
        note(await callStaffUpdate(client, { actorUserId: lohn.userId, role: "lohn", applicantId: id, section: "bank", values, version: state.version }));
      };
      const claimThenFinish = async (id: string, status: string) => {
        const r = note(await client.rpc("zvoove_export_acquire_claim", { p_applicant_id: id, p_office_branch: "Mannheim", p_office_user_id: office.userId, p_scope: "full" }));
        const rows = (r.data as Array<{ export_claim_token: string }> | null) ?? [];
        if (rows[0]) note(await client.rpc("zvoove_export_finalize_attempt", { p_claim_token: rows[0].export_claim_token, p_status: status, p_error_code: status === "failed" ? "zvoove_write_failed" : null }));
      };
      const docsClaim = async (id: string) => {
        const r = note(await client.rpc("zvoove_export_acquire_claim", { p_applicant_id: id, p_office_branch: "Mannheim", p_office_user_id: office.userId, p_scope: "documents_only" }));
        const rows = (r.data as Array<{ export_claim_token: string }> | null) ?? [];
        if (rows[0]) note(await client.rpc("zvoove_export_finalize_attempt", { p_claim_token: rows[0].export_claim_token, p_status: "failed", p_error_code: "zvoove_write_failed" }));
      };
      const transition = async (id: string) => note(await client.rpc("office_transition_applicant_workflow", { p_applicant_id: id, p_target_status: "export_ready", p_office_user_id: office.userId, p_office_branch: "Mannheim" }));
      const complete = async (id: string) => note(await client.rpc("lohn_complete_applicant_review", { p_lohn_user_id: lohn.userId, p_applicant_id: id }));

      for (let round = 0; round < 12; round++) {
        const ops: Array<Promise<unknown>> = [];
        for (const id of pre) {
          ops.push(officeEdit(id, round), officeEdit(id, round + 100));
          if (Math.random() < 0.5) ops.push(claimThenFinish(id, Math.random() < 0.7 ? "failed" : "verification_failed"));
          if (Math.random() < 0.3) ops.push(transition(id));
        }
        for (const id of exported) {
          ops.push(lohnEdit(id, round), lohnEdit(id, round + 100), docsClaim(id), complete(id), officeEdit(id, round));
        }
        await Promise.all(ops);
      }
      expect(errorCodes.filter((c) => c === "40P01" || c === "40001" || c === "55P03")).toEqual([]);

      // invariants: every history row belongs to exactly one successful save, Office never edited an exported applicant
      for (const id of exported) {
        const roles = (await pool.query("select distinct actor_role from public.applicant_change_events where applicant_id = $1", [id])).rows.map((r) => r.actor_role);
        expect(roles.filter((r) => r !== "lohn")).toEqual([]);
      }
      const empty = await pool.query(
        `select count(*)::int as n from public.applicant_change_events e
         where not exists (select 1 from public.applicant_change_event_fields f where f.event_id = e.id)`,
      );
      expect(empty.rows[0].n).toBe(0);
    });
  });

  // ---------------------------------------------------------------------
  // 3. Sensitive values: adversarial leakage
  // ---------------------------------------------------------------------
  describe("sensitive values never leak", () => {
    test("every storage and response path of a multi-step IBAN / Steuer-ID / SSN history is free of the full values", async () => {
      const id = await submitted();
      await saveSection(client, office, id, "bank", { iban: "de02 1203 0000 0000 2020 51" }, pool);
      await saveSection(client, office, id, "tax", { tax_id: ` ${TAX_A.slice(0, 5)} ${TAX_A.slice(5)} ` }, pool);
      await saveSection(client, office, id, "tax", { tax_id: TAX_B }, pool);
      await saveSection(client, office, id, "tax", { tax_id: null }, pool);
      await saveSection(client, office, id, "insurance", { social_security_number: SSN_A.toLowerCase() }, pool);
      await saveSection(client, office, id, "insurance", { social_security_number: null }, pool);
      await exportApplicant(client, id, office.userId);
      await saveSection(client, lohn, id, "bank", { iban: IBAN_A }, pool);

      const everything = [
        JSON.stringify((await pool.query("select to_jsonb(e) as j from public.applicant_change_events e where applicant_id = $1", [id])).rows),
        JSON.stringify(
          (await pool.query(
            "select to_jsonb(f) as j from public.applicant_change_event_fields f join public.applicant_change_events e on e.id = f.event_id where e.applicant_id = $1",
            [id],
          )).rows,
        ),
        JSON.stringify(await listChanges(client, lohn.userId, "lohn", id)),
        JSON.stringify(await listChanges(client, office.userId, "office", id)),
        JSON.stringify((await client.from("applicant_change_event_fields").select("*").limit(1000)).data ?? []),
      ].join("\n");
      for (const secret of SECRETS) {
        expect(everything, `secret ${secret.slice(-4)}`).not.toContain(secret);
        expect(everything.toLowerCase()).not.toContain(secret.toLowerCase());
        expect(everything.replace(/\s+/g, "")).not.toContain(secret);
      }
      const fields = (await listChanges(client, office.userId, "office", id)).flatMap((e) => e.fields);
      for (const f of fields.filter((x) => x.field_key === "social_security_number")) {
        expect(f).toEqual({ field_key: "social_security_number", previous_value: null, new_value: null, redaction: "changed_only" });
      }
      for (const f of fields.filter((x) => x.field_key === "iban" || x.field_key === "tax_id")) {
        for (const value of [f.previous_value, f.new_value]) {
          if (value !== null) expect(String(value)).toMatch(/^•••• [0-9A-Z]{4}$/);
        }
      }
    });

    test("error responses of the new RPCs never echo a submitted sensitive value", async () => {
      const id = await submitted();
      const state = await getEditState(client, office.userId, "office", id);
      const bank = await currentSectionValues(pool, id, "bank");
      const tax = await currentSectionValues(pool, id, "tax");
      const insurance = await currentSectionValues(pool, id, "insurance");
      const attempts: Array<[string, Record<string, unknown>]> = [
        ["bank", { ...bank, iban: "DE89370400440532013001" }],
        ["bank", { ...bank, iban: 12345678901234567890 }],
        ["bank", { ...bank, [IBAN_A]: IBAN_A }],
        ["bank", { ...bank, secretLookingKey: IBAN_B }],
        ["tax", { ...tax, tax_id: "12345678901" }],
        ["tax", { ...tax, tax_id: { nested: TAX_A } }],
        ["insurance", { ...insurance, social_security_number: "15070649C104" }],
        ["insurance", { ...insurance, social_security_number: SSN_A, provider_name: "" }],
      ];
      for (const [section, values] of attempts) {
        const result = await callStaffUpdate(client, { actorUserId: office.userId, role: "office", applicantId: id, section, values, version: state.version });
        expect(result.error, section).not.toBeNull();
        const text = JSON.stringify(result.error);
        for (const secret of [...SECRETS, "DE89370400440532013001", "12345678901", "15070649C104", "12345678901234567890"]) {
          expect(text, `${section} error`).not.toContain(secret);
        }
      }
      expect(await countEvents(pool, id)).toBe(0);
    });

    test("the history stores only masks even when old and new share the same last four characters", async () => {
      const id = await submitted();
      // a historical value that merely ends in the same four digits as the new, valid one
      await pool.query("update public.applicant_profiles set tax_id = '99999992719' where applicant_id = $1", [id]);
      await saveSection(client, office, id, "tax", { tax_id: TAX_A }, pool);
      const [event] = await listChanges(client, office.userId, "office", id);
      expect(event.fields[0]).toEqual({ field_key: "tax_id", previous_value: "•••• 2719", new_value: "•••• 2719", redaction: "masked_last4" });
    });
  });

  // ---------------------------------------------------------------------
  // 4. Where IBAN / Steuer-ID leave the database
  // ---------------------------------------------------------------------
  describe("Office full-value boundary", () => {
    test("only the detail RPCs (Office detail, Lohn profile, Lohn bank card) return IBAN / Steuer-ID / SSN columns; no list, dashboard, invitation or export-history RPC does", async () => {
      const rows = (
        await pool.query(
          `select p.proname, pg_get_function_result(p.oid) as result
           from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'public' and p.proname ~ '^(office|lohn|staff|zvoove)_'
             and pg_get_function_result(p.oid) ~* '(^|[^a-z_])(iban|tax_id|social_security_number)([^a-z_]|$)'
           order by 1`,
        )
      ).rows.map((r) => r.proname);
      // BANK-02: lohn_get_applicant_bank is the Lohn bank card (holder, IBAN, bank); same Lohn access check as
      // lohn_get_applicant_profile (own branch, exported applicants only).
      expect(rows).toEqual([
        "lohn_get_applicant_bank",
        "lohn_get_applicant_profile",
        "office_get_applicant_detail",
        "office_get_applicant_detail_v2",
      ]);
    });

    test("the detail RPC authorizes the branch before returning any value, and anon/authenticated cannot call it", async () => {
      const id = await submitted();
      const wrong = await client.rpc("office_get_applicant_detail_v2", { p_applicant_id: id, p_office_branch: "Hannover" });
      expectRpcError(wrong, "P0002");
      expect(JSON.stringify(wrong)).not.toContain("DE89");
      const none = await client.rpc("office_get_applicant_detail_v2", { p_applicant_id: id, p_office_branch: null });
      expectRpcError(none, "P0004");
      const right = (expectRpcSuccess(await client.rpc("office_get_applicant_detail_v2", { p_applicant_id: id, p_office_branch: "Mannheim" })) as Array<{ iban: string }>)[0];
      expect(right.iban).toBe(IBAN_A);
      const anon = createTestAnonClient();
      expectPermissionDenied(await anon.rpc("office_get_applicant_detail_v2", { p_applicant_id: id, p_office_branch: "Mannheim" }));
      const session = createTestAnonClient();
      await session.auth.signInWithPassword({ email: officeEmail, password: "Test-Password-1!" });
      expectPermissionDenied(await session.rpc("office_get_applicant_detail_v2", { p_applicant_id: id, p_office_branch: "Mannheim" }));
      expectPermissionDenied(await session.from("applicant_profiles").select("iban").eq("applicant_id", id));
    });

    test("an Office user of another branch is refused by the staff read RPCs without learning that the applicant exists", async () => {
      const id = await submitted();
      const read = await client.rpc("staff_get_applicant_section", { p_actor_user_id: otherBranchOffice.userId, p_actor_role: "office", p_applicant_id: id, p_section: "bank" });
      expectRpcError(read, "P0002");
      expect(JSON.stringify(read)).not.toContain("DE89");
    });
  });

  // ---------------------------------------------------------------------
  // 5. Exact privilege matrix of every new object
  // ---------------------------------------------------------------------
  describe("privilege matrix of every new object", () => {
    const PUBLIC_RPCS = ["staff_get_applicant_edit_state", "staff_get_applicant_section", "staff_list_applicant_changes", "staff_update_applicant_profile"];
    const NO_ONE = [
      "internal_is_valid_iban", "internal_is_valid_tax_id", "internal_is_valid_social_security_number", "internal_mask_last4",
      "internal_staff_json_text", "internal_staff_json_bool", "internal_staff_json_int", "internal_staff_json_date",
      "internal_staff_section_keys", "internal_staff_authorize", "internal_staff_edit_block_reason",
      "guard_applicant_change_history_immutable",
    ];

    test("functions: exactly the four RPCs are executable, by service_role only; every helper by nobody", async () => {
      const rows = (
        await pool.query(
          `select p.proname,
                  has_function_privilege('anon', p.oid, 'EXECUTE') as anon,
                  has_function_privilege('authenticated', p.oid, 'EXECUTE') as authenticated,
                  has_function_privilege('service_role', p.oid, 'EXECUTE') as service_role,
                  coalesce((select bool_or(a.grantee = 0) from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.privilege_type = 'EXECUTE'), false) as public_exec,
                  p.prosecdef, (p.proconfig = array['search_path=""']) as pinned
           from pg_proc p
           where p.pronamespace = 'public'::regnamespace
             and (p.proname like 'staff\\_%' or p.proname = any($1))
           order by 1`,
          [NO_ONE],
        )
      ).rows;
      const byName = new Map(rows.map((r) => [r.proname, r]));
      expect([...byName.keys()].sort()).toEqual([...PUBLIC_RPCS, ...NO_ONE].sort());
      for (const name of PUBLIC_RPCS) {
        expect(byName.get(name), name).toMatchObject({ anon: false, authenticated: false, service_role: true, public_exec: false, prosecdef: true, pinned: true });
      }
      for (const name of NO_ONE) {
        expect(byName.get(name), name).toMatchObject({ anon: false, authenticated: false, service_role: false, public_exec: false });
      }
      // every SECURITY DEFINER function of this feature pins an empty search_path
      for (const r of rows.filter((x) => x.prosecdef)) expect(r.pinned, r.proname).toBe(true);
    });

    test("tables: no privilege for anon / authenticated / PUBLIC; service_role may only read the listed columns", async () => {
      for (const table of ["applicant_change_events", "applicant_change_event_fields"]) {
        const cols = (await pool.query("select attname from pg_attribute where attrelid = $1::regclass and attnum > 0 and not attisdropped order by attnum", [`public.${table}`])).rows.map((r) => r.attname);
        for (const role of ["anon", "authenticated", "service_role", "public"]) {
          for (const priv of ["INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"]) {
            expect((await pool.query("select has_table_privilege($1, $2, $3) as ok", [role, `public.${table}`, priv])).rows[0].ok, `${role} ${priv} ${table}`).toBe(false);
          }
          expect((await pool.query("select has_table_privilege($1, $2, 'SELECT') as ok", [role, `public.${table}`])).rows[0].ok, `${role} table SELECT`).toBe(false);
          for (const col of cols) {
            const allowed = role === "service_role";
            expect((await pool.query("select has_column_privilege($1, $2, $3, 'SELECT') as ok", [role, `public.${table}`, col])).rows[0].ok, `${role} ${table}.${col}`).toBe(allowed);
            for (const priv of ["INSERT", "UPDATE", "REFERENCES"]) {
              expect((await pool.query("select has_column_privilege($1, $2, $3, $4) as ok", [role, `public.${table}`, col, priv])).rows[0].ok, `${role} ${priv} ${table}.${col}`).toBe(false);
            }
          }
        }
        const rls = (await pool.query("select relrowsecurity from pg_class where oid = $1::regclass", [`public.${table}`])).rows[0].relrowsecurity;
        expect(rls).toBe(true);
      }
    });

    test("no sequences and no views were added; the tables own no serial/identity columns", async () => {
      const seq = await pool.query(
        `select count(*)::int as n from pg_class c join pg_depend d on d.objid = c.oid join pg_class t on t.oid = d.refobjid
         where c.relkind = 'S' and t.relname in ('applicant_change_events', 'applicant_change_event_fields')`,
      );
      expect(seq.rows[0].n).toBe(0);
      const views = await pool.query("select count(*)::int as n from pg_views where schemaname = 'public' and definition ilike '%applicant_change_event%'");
      expect(views.rows[0].n).toBe(0);
    });

    test("signed-in staff browser sessions cannot reach any new object directly (RPCs, tables)", async () => {
      for (const [email, password, userId, role] of [
        [officeEmail, "Test-Password-1!", office.userId, "office"],
        [lohnEmail, "Lohn-Test-Password-1!", lohn.userId, "lohn"],
      ] as const) {
        const session = createTestAnonClient();
        expect((await session.auth.signInWithPassword({ email, password })).error).toBeNull();
        const id = randomUUID();
        const actor = { p_actor_user_id: userId, p_actor_role: role, p_applicant_id: id };
        expectPermissionDenied(await session.rpc("staff_get_applicant_edit_state", actor));
        expectPermissionDenied(await session.rpc("staff_list_applicant_changes", actor));
        expectPermissionDenied(await session.rpc("staff_get_applicant_section", { ...actor, p_section: "address" }));
        expectPermissionDenied(
          await session.rpc("staff_update_applicant_profile", { ...actor, p_section: "address", p_values: {}, p_expected_version: "2000-01-01T00:00:00Z" }),
        );
        expectPermissionDenied(await session.rpc("internal_staff_authorize", actor));
        expectPermissionDenied(await session.rpc("internal_is_valid_iban", { p_value: "x" }));
        expectPermissionDenied(await session.rpc("internal_mask_last4", { p_value: "x" }));
        for (const table of ["applicant_change_events", "applicant_change_event_fields"]) {
          expectPermissionDenied(await session.from(table).select("id").limit(1));
        }
      }
    });
  });
});
