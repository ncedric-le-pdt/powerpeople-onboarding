import { afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { randomUUID } from "crypto";
import { createTestDatabasePool, createTestServiceRoleClient, createTestAnonClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import { createSyntheticApplicant } from "../../helpers/applicant-fixtures";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

const ZERO_UUID = "00000000-0000-0000-0000-000000000000";

// This ticket deliberately creates no write RPC for these tables (see
// the migration's own header comment) — a real "create issuance" /
// "record return" / "record send attempt" RPC belongs to the tickets
// that implement the PDF-generation/email/upload behavior that would
// actually call them. Every other integration test in this project
// creates fixtures exclusively through a real RPC and reserves the
// privileged Postgres pool for cleanup only; this file is the
// deliberate, narrow exception to that convention, because there is
// nothing else available yet to create these particular rows with.
// Once the real issuance/return/send-attempt RPCs exist, tests for
// *their* behavior should go through them, not this helper.
async function insertBelehrung(
  dbPool: Pool,
  applicantId: string,
  overrides: Partial<{
    belehrungType: string;
    templateVersion: string;
    instructionDate: string;
    generatedStoragePath: string;
    recipientEmail: string;
    deliveryStatus: string;
    sentAt: string | null;
    returnStatus: string;
    sourceFirstName: string;
    sourceLastName: string;
  }> = {},
) {
  const values = {
    belehrungType: overrides.belehrungType ?? "sicherheitsbelehrung",
    templateVersion: overrides.templateVersion ?? "sicherheitsbelehrung-v1",
    instructionDate: overrides.instructionDate ?? "2026-09-07",
    generatedStoragePath: overrides.generatedStoragePath ?? `belehrungen/${randomUUID()}/generated.pdf`,
    recipientEmail: overrides.recipientEmail ?? "belehrung-test@example.invalid",
    deliveryStatus: overrides.deliveryStatus,
    sentAt: overrides.sentAt,
    returnStatus: overrides.returnStatus,
    // Ticket 3: immutable issuance-time name snapshot, NOT NULL — every
    // insert (including this test-only raw-SQL helper) must supply one.
    sourceFirstName: overrides.sourceFirstName ?? "Test",
    sourceLastName: overrides.sourceLastName ?? "Applicant",
  };
  const columns = ["applicant_id", "belehrung_type", "template_version", "instruction_date",
    "generated_storage_path", "recipient_email", "source_first_name", "source_last_name"];
  const params: unknown[] = [
    applicantId, values.belehrungType, values.templateVersion, values.instructionDate,
    values.generatedStoragePath, values.recipientEmail, values.sourceFirstName, values.sourceLastName,
  ];
  if (values.deliveryStatus !== undefined) {
    columns.push("delivery_status");
    params.push(values.deliveryStatus);
  }
  if (values.sentAt !== undefined) {
    columns.push("sent_at");
    params.push(values.sentAt);
  }
  if (values.returnStatus !== undefined) {
    columns.push("return_status");
    params.push(values.returnStatus);
  }
  const placeholders = params.map((_, i) => `$${i + 1}`).join(", ");
  const result = await dbPool.query(
    `insert into public.applicant_belehrungen (${columns.join(", ")})
     values (${placeholders})
     returning *, to_char(valid_until, 'YYYY-MM-DD') as valid_until_text`,
    params,
  );
  return result.rows[0];
}

async function insertReturn(
  dbPool: Pool,
  applicantBelehrungId: string,
  overrides: Partial<{
    storagePath: string;
    status: string;
    reviewedAt: string | null;
    reviewedBy: string | null;
    rejectionReason: string | null;
  }> = {},
) {
  const status = overrides.status ?? "pending_review";
  const result = await dbPool.query(
    `insert into public.belehrung_returns
       (applicant_belehrung_id, storage_path, mime_type, status, reviewed_at, rejection_reason)
     values ($1, $2, 'application/pdf', $3, $4, $5)
     returning *`,
    [
      applicantBelehrungId,
      overrides.storagePath ?? `belehrungen/${applicantBelehrungId}/returned-${randomUUID()}.pdf`,
      status,
      overrides.reviewedAt ?? null,
      overrides.rejectionReason ?? null,
    ],
  );
  return result.rows[0];
}

async function insertSendAttempt(
  dbPool: Pool,
  applicantBelehrungId: string,
  overrides: Partial<{ status: string; recipientEmail: string }> = {},
) {
  const result = await dbPool.query(
    `insert into public.belehrung_send_attempts
       (applicant_belehrung_id, status, recipient_email)
     values ($1, $2, $3)
     returning *`,
    [
      applicantBelehrungId,
      overrides.status ?? "sent",
      overrides.recipientEmail ?? "belehrung-test@example.invalid",
    ],
  );
  return result.rows[0];
}

async function insertReturnToken(
  dbPool: Pool,
  applicantBelehrungId: string,
  overrides: Partial<{ tokenHash: string; expiresAt: string }> = {},
) {
  const result = await dbPool.query(
    `insert into public.belehrung_return_tokens
       (applicant_belehrung_id, token_hash, expires_at)
     values ($1, $2, $3)
     returning *`,
    [
      applicantBelehrungId,
      overrides.tokenHash ?? randomUUID(),
      overrides.expiresAt ?? new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    ],
  );
  return result.rows[0];
}

describe.skipIf(!hasIsolatedTestEnvironment)("Belehrungen data model (Ticket 1 — schema foundation)", () => {
  let serviceClient: SupabaseClient;
  let anonClient: SupabaseClient;
  let dbPool: Pool;
  const tracker = new TestApplicantTracker();

  beforeAll(() => {
    serviceClient = createTestServiceRoleClient();
    anonClient = createTestAnonClient();
    dbPool = createTestDatabasePool();
  });

  afterEach(async () => {
    // applicant_id is ON DELETE RESTRICT (not CASCADE — see the
    // migration's own header comment for why), so an applicant with a
    // still-existing applicant_belehrungen row cannot be deleted at
    // all. Every belehrung_returns/belehrung_send_attempts/
    // belehrung_return_tokens row cascades away with its own
    // applicant_belehrungen row automatically; only the issuance rows
    // themselves must be cleared explicitly, before the tracker's own
    // applicant cleanup runs.
    const applicantIds = tracker.getTrackedApplicantIds();
    if (applicantIds.length > 0) {
      await dbPool.query(
        `delete from public.applicant_belehrungen where applicant_id = any($1::uuid[])`,
        [applicantIds],
      );
    }
    await tracker.cleanup(serviceClient, dbPool);
  });

  async function trackedApplicant() {
    const { applicantId } = await createSyntheticApplicant(serviceClient);
    tracker.track(applicantId);
    return applicantId;
  }

  // The applicantId + insertBelehrung pair repeats across most tests
  // below with no overrides needed; factored here so those tests read
  // as one line. Tests that need the bare applicantId for something
  // else (a second issuance, a raw negative-path insert) still call
  // trackedApplicant()/insertBelehrung() directly.
  async function freshIssuance(overrides: Parameters<typeof insertBelehrung>[2] = {}) {
    const applicantId = await trackedApplicant();
    const belehrung = await insertBelehrung(dbPool, applicantId, overrides);
    return { applicantId, belehrung };
  }

  test("1. an issuance row can reference a valid applicant", async () => {
    const { applicantId, belehrung } = await freshIssuance();
    expect(belehrung.applicant_id).toBe(applicantId);
    expect(belehrung.id).toBeTruthy();
  });

  test("2. an issuance referencing a non-existent applicant is rejected", async () => {
    await expect(insertBelehrung(dbPool, ZERO_UUID)).rejects.toThrow(/foreign key constraint/i);
  });

  test("applicant_id is ON DELETE RESTRICT: an applicant with an existing issuance cannot be deleted", async () => {
    const { applicantId } = await freshIssuance();

    await expect(
      dbPool.query(`delete from public.applicants where id = $1`, [applicantId]),
    ).rejects.toThrow(/violates foreign key constraint/i);

    // Once the issuance itself is gone, deleting the applicant is fine
    // again — RESTRICT only blocks the delete while a referencing row
    // still exists, it does not permanently lock the applicant.
    await dbPool.query(`delete from public.applicant_belehrungen where applicant_id = $1`, [applicantId]);
    await expect(
      dbPool.query(`delete from public.applicants where id = $1`, [applicantId]),
    ).resolves.toBeTruthy();
  });

  test("3. exactly the two currently-supported Belehrung types are accepted, a third is rejected", async () => {
    const applicantId = await trackedApplicant();
    const sicherheit = await insertBelehrung(dbPool, applicantId, { belehrungType: "sicherheitsbelehrung" });
    expect(sicherheit.belehrung_type).toBe("sicherheitsbelehrung");
    const folge = await insertBelehrung(dbPool, applicantId, { belehrungType: "folgebelehrung" });
    expect(folge.belehrung_type).toBe("folgebelehrung");

    await expect(
      insertBelehrung(dbPool, applicantId, { belehrungType: "erstbelehrung" }),
    ).rejects.toThrow(/violates check constraint/i);
  });

  describe("4. validity calculation (valid_until = instruction_date + 1 year)", () => {
    // valid_until_text is a plain to_char() string, never a JS Date —
    // `pg` parses a `date` column into a Date constructed at local
    // midnight, and .toISOString() then reinterprets that as UTC,
    // silently shifting the calendar day whenever the test runner's
    // local timezone isn't UTC. Comparing text avoids that entirely.
    test("normal case", async () => {
      const { belehrung } = await freshIssuance({ instructionDate: "2026-09-07" });
      expect(belehrung.valid_until_text).toBe("2027-09-07");
    });

    test("year boundary (Dec 31 -> Dec 31 next year)", async () => {
      const { belehrung } = await freshIssuance({ instructionDate: "2027-12-31" });
      expect(belehrung.valid_until_text).toBe("2028-12-31");
    });

    test("leap day clamps to Feb 28 the following (non-leap) year, not March 1", async () => {
      const { belehrung } = await freshIssuance({ instructionDate: "2028-02-29" });
      expect(belehrung.valid_until_text).toBe("2029-02-28");
    });

    test("valid_until cannot be set explicitly — it is a generated column", async () => {
      const applicantId = await trackedApplicant();
      await expect(
        dbPool.query(
          `insert into public.applicant_belehrungen
             (applicant_id, belehrung_type, template_version, instruction_date,
              generated_storage_path, recipient_email, valid_until)
           values ($1, 'sicherheitsbelehrung', 'v1', '2026-09-07',
              'belehrungen/x/generated.pdf', 'x@example.invalid', '2099-01-01')`,
          [applicantId],
        ),
      ).rejects.toThrow(/cannot insert a non-DEFAULT value into column "valid_until"/i);
    });
  });

  describe("5. delivery_status constraints", () => {
    test("defaults to 'pending'", async () => {
      const { belehrung } = await freshIssuance();
      expect(belehrung.delivery_status).toBe("pending");
    });

    test("'sent' (with sent_at) and 'failed' are both accepted", async () => {
      const applicantId = await trackedApplicant();
      const sent = await insertBelehrung(dbPool, applicantId, {
        deliveryStatus: "sent",
        sentAt: new Date().toISOString(),
      });
      expect(sent.delivery_status).toBe("sent");
      // Distinct instructionDate: delivery_status/sent_at aren't part of
      // the Ticket 3 issuance-identity uniqueness constraint, so a second
      // row for the same applicant/type/version/name/date would collide
      // with the first — this is two independent issuances, not the same
      // request twice, so a different date is the correct differentiator.
      const failed = await insertBelehrung(dbPool, applicantId, {
        deliveryStatus: "failed",
        instructionDate: "2026-09-08",
      });
      expect(failed.delivery_status).toBe("failed");
    });

    test("an unrecognized delivery_status is rejected", async () => {
      const applicantId = await trackedApplicant();
      await expect(
        insertBelehrung(dbPool, applicantId, { deliveryStatus: "in_flight" }),
      ).rejects.toThrow(/violates check constraint/i);
    });

    // sent_at must agree with delivery_status — a contradictory
    // combination (claims "sent" with no timestamp, or claims
    // "pending"/"failed" while recording one) is rejected outright.
    test("'sent' WITHOUT sent_at is rejected", async () => {
      const applicantId = await trackedApplicant();
      await expect(
        insertBelehrung(dbPool, applicantId, { deliveryStatus: "sent" }),
      ).rejects.toThrow(/violates check constraint/i);
    });

    test("'pending' WITH sent_at is rejected", async () => {
      const applicantId = await trackedApplicant();
      await expect(
        insertBelehrung(dbPool, applicantId, { deliveryStatus: "pending", sentAt: new Date().toISOString() }),
      ).rejects.toThrow(/violates check constraint/i);
    });

    test("'failed' WITH sent_at is rejected", async () => {
      const applicantId = await trackedApplicant();
      await expect(
        insertBelehrung(dbPool, applicantId, { deliveryStatus: "failed", sentAt: new Date().toISOString() }),
      ).rejects.toThrow(/violates check constraint/i);
    });
  });

  describe("6. return_status constraints", () => {
    test("defaults to 'awaiting'", async () => {
      const { belehrung } = await freshIssuance();
      expect(belehrung.return_status).toBe("awaiting");
    });

    test("'returned', 'rejected', and 'verified' are all accepted", async () => {
      const applicantId = await trackedApplicant();
      // Each iteration is a separate issuance for the same applicant —
      // return_status isn't part of the Ticket 3 issuance-identity
      // uniqueness constraint, so a distinct instructionDate per
      // iteration is required to avoid colliding with the previous one.
      const statuses = ["returned", "rejected", "verified"];
      for (const [index, status] of statuses.entries()) {
        const row = await insertBelehrung(dbPool, applicantId, {
          returnStatus: status,
          instructionDate: `2026-09-0${7 + index}`,
        });
        expect(row.return_status).toBe(status);
      }
    });

    test("an unrecognized return_status is rejected", async () => {
      const applicantId = await trackedApplicant();
      await expect(
        insertBelehrung(dbPool, applicantId, { returnStatus: "signed" }),
      ).rejects.toThrow(/violates check constraint/i);
    });
  });

  test("7. a return attempt belongs to exactly one issuance, and a non-existent issuance is rejected", async () => {
    const { belehrung } = await freshIssuance();
    const ret = await insertReturn(dbPool, belehrung.id);
    expect(ret.applicant_belehrung_id).toBe(belehrung.id);

    await expect(insertReturn(dbPool, ZERO_UUID)).rejects.toThrow(/foreign key constraint/i);
  });

  test("8. multiple return attempts can coexist for the same issuance", async () => {
    const { belehrung } = await freshIssuance();
    const first = await insertReturn(dbPool, belehrung.id);
    const second = await insertReturn(dbPool, belehrung.id);
    expect(first.id).not.toBe(second.id);

    const all = await dbPool.query(
      `select id from public.belehrung_returns where applicant_belehrung_id = $1`,
      [belehrung.id],
    );
    expect(all.rows).toHaveLength(2);
  });

  test("9. a rejected historical return remains, unmodified, alongside a later corrected return", async () => {
    const { belehrung } = await freshIssuance();
    const rejected = await insertReturn(dbPool, belehrung.id, {
      status: "rejected",
      reviewedAt: new Date().toISOString(),
      rejectionReason: "Unterschrift fehlt",
    });
    const corrected = await insertReturn(dbPool, belehrung.id, { status: "pending_review" });

    expect(rejected.id).not.toBe(corrected.id);

    const stillRejected = await dbPool.query(
      `select status, rejection_reason from public.belehrung_returns where id = $1`,
      [rejected.id],
    );
    expect(stillRejected.rows[0].status).toBe("rejected");
    expect(stillRejected.rows[0].rejection_reason).toBe("Unterschrift fehlt");

    const both = await dbPool.query(
      `select id from public.belehrung_returns where applicant_belehrung_id = $1 order by uploaded_at`,
      [belehrung.id],
    );
    expect(both.rows.map((r) => r.id)).toEqual([rejected.id, corrected.id]);
  });

  describe("10. review-metadata consistency constraints on belehrung_returns", () => {
    test("pending_review with no review metadata is accepted", async () => {
      const { belehrung } = await freshIssuance();
      const row = await insertReturn(dbPool, belehrung.id, { status: "pending_review" });
      expect(row.status).toBe("pending_review");
    });

    test("pending_review WITH a reviewed_at is rejected (pretending review already happened)", async () => {
      const { belehrung } = await freshIssuance();
      await expect(
        insertReturn(dbPool, belehrung.id, { status: "pending_review", reviewedAt: new Date().toISOString() }),
      ).rejects.toThrow(/violates check constraint/i);
    });

    test("verified WITHOUT reviewed_at is rejected", async () => {
      const { belehrung } = await freshIssuance();
      await expect(insertReturn(dbPool, belehrung.id, { status: "verified" })).rejects.toThrow(
        /violates check constraint/i,
      );
    });

    test("verified WITH reviewed_at and no rejection_reason is accepted", async () => {
      const { belehrung } = await freshIssuance();
      const row = await insertReturn(dbPool, belehrung.id, {
        status: "verified",
        reviewedAt: new Date().toISOString(),
      });
      expect(row.status).toBe("verified");
    });

    test("rejected WITHOUT a rejection_reason is rejected", async () => {
      const { belehrung } = await freshIssuance();
      await expect(
        insertReturn(dbPool, belehrung.id, { status: "rejected", reviewedAt: new Date().toISOString() }),
      ).rejects.toThrow(/violates check constraint/i);
    });

    test("rejected WITH reviewed_at and rejection_reason is accepted", async () => {
      const { belehrung } = await freshIssuance();
      const row = await insertReturn(dbPool, belehrung.id, {
        status: "rejected",
        reviewedAt: new Date().toISOString(),
        rejectionReason: "Datei ist kein PDF",
      });
      expect(row.status).toBe("rejected");
    });

    test("a non-PDF mime_type is rejected (V1 is PDF-only)", async () => {
      const { belehrung } = await freshIssuance();
      await expect(
        dbPool.query(
          `insert into public.belehrung_returns (applicant_belehrung_id, storage_path, mime_type)
           values ($1, $2, 'image/png')`,
          [belehrung.id, `belehrungen/${belehrung.id}/x.png`],
        ),
      ).rejects.toThrow(/violates check constraint/i);
    });
  });

  test("11. token_hash must be unique", async () => {
    const applicantId = await trackedApplicant();
    const belehrungA = await insertBelehrung(dbPool, applicantId);
    // Distinct instructionDate: this test needs two distinct issuance
    // rows to attach tokens to, unrelated to Ticket 3's issuance-identity
    // uniqueness constraint — a second default-identical insert for the
    // same applicant would otherwise collide with belehrungA.
    const belehrungB = await insertBelehrung(dbPool, applicantId, { instructionDate: "2026-09-08" });
    const sharedHash = randomUUID();
    await insertReturnToken(dbPool, belehrungA.id, { tokenHash: sharedHash });
    await expect(insertReturnToken(dbPool, belehrungB.id, { tokenHash: sharedHash })).rejects.toThrow(
      /duplicate key value violates unique constraint/i,
    );
  });

  test("12. a return token belongs to exactly one issuance, and a non-existent issuance is rejected", async () => {
    const { belehrung } = await freshIssuance();
    const token = await insertReturnToken(dbPool, belehrung.id);
    expect(token.applicant_belehrung_id).toBe(belehrung.id);

    await expect(insertReturnToken(dbPool, ZERO_UUID)).rejects.toThrow(/foreign key constraint/i);
  });

  test("token expires_at must be after created_at", async () => {
    const { belehrung } = await freshIssuance();
    await expect(
      insertReturnToken(dbPool, belehrung.id, { expiresAt: new Date(Date.now() - 60_000).toISOString() }),
    ).rejects.toThrow(/violates check constraint/i);
  });

  test("13. multiple send attempts can coexist for the same issuance", async () => {
    const { belehrung } = await freshIssuance();
    const first = await insertSendAttempt(dbPool, belehrung.id, { status: "failed" });
    const second = await insertSendAttempt(dbPool, belehrung.id, { status: "sent" });
    expect(first.id).not.toBe(second.id);

    const all = await dbPool.query(
      `select id from public.belehrung_send_attempts where applicant_belehrung_id = $1`,
      [belehrung.id],
    );
    expect(all.rows).toHaveLength(2);
  });

  test("14. a failed send attempt remains in history alongside a later successful one", async () => {
    const { belehrung } = await freshIssuance();
    const failed = await insertSendAttempt(dbPool, belehrung.id, { status: "failed" });
    const sent = await insertSendAttempt(dbPool, belehrung.id, { status: "sent" });

    const stillFailed = await dbPool.query(
      `select status from public.belehrung_send_attempts where id = $1`,
      [failed.id],
    );
    expect(stillFailed.rows[0].status).toBe("failed");

    const stillSent = await dbPool.query(
      `select status from public.belehrung_send_attempts where id = $1`,
      [sent.id],
    );
    expect(stillSent.rows[0].status).toBe("sent");

    await expect(
      dbPool.query(`insert into public.belehrung_send_attempts (applicant_belehrung_id, status, recipient_email)
                     values ($1, 'in_progress', 'x@example.invalid')`, [belehrung.id]),
    ).rejects.toThrow(/violates check constraint/i);
  });

  test("15. service_role can read every new table directly (the grant this migration actually gives it)", async () => {
    const { belehrung } = await freshIssuance();
    await insertReturn(dbPool, belehrung.id);
    await insertSendAttempt(dbPool, belehrung.id);
    await insertReturnToken(dbPool, belehrung.id);

    const { data: belehrungen, error: e1 } = await serviceClient
      .from("applicant_belehrungen")
      .select("id")
      .eq("id", belehrung.id);
    expect(e1).toBeNull();
    expect(belehrungen).toHaveLength(1);

    const { data: returns, error: e2 } = await serviceClient
      .from("belehrung_returns")
      .select("id")
      .eq("applicant_belehrung_id", belehrung.id);
    expect(e2).toBeNull();
    expect(returns).toHaveLength(1);

    const { data: attempts, error: e3 } = await serviceClient
      .from("belehrung_send_attempts")
      .select("id")
      .eq("applicant_belehrung_id", belehrung.id);
    expect(e3).toBeNull();
    expect(attempts).toHaveLength(1);

    const { data: tokens, error: e4 } = await serviceClient
      .from("belehrung_return_tokens")
      .select("id")
      .eq("applicant_belehrung_id", belehrung.id);
    expect(e4).toBeNull();
    expect(tokens).toHaveLength(1);
  });

  test("service_role has no direct INSERT/UPDATE/DELETE grant on any of the new tables (writes are RPC-only, once an RPC exists)", async () => {
    const applicantId = await trackedApplicant();

    const { error: insertError } = await serviceClient.from("applicant_belehrungen").insert({
      applicant_id: applicantId,
      belehrung_type: "sicherheitsbelehrung",
      template_version: "v1",
      instruction_date: "2026-09-07",
      generated_storage_path: "x",
      recipient_email: "x@example.invalid",
    });
    expect(insertError).not.toBeNull();
    expect(insertError!.code).toBe("42501"); // insufficient_privilege

    const belehrung = await insertBelehrung(dbPool, applicantId);
    const { error: updateError } = await serviceClient
      .from("applicant_belehrungen")
      .update({ delivery_status: "sent" })
      .eq("id", belehrung.id);
    expect(updateError).not.toBeNull();
    expect(updateError!.code).toBe("42501");

    const { error: deleteError } = await serviceClient
      .from("applicant_belehrungen")
      .delete()
      .eq("id", belehrung.id);
    expect(deleteError).not.toBeNull();
    expect(deleteError!.code).toBe("42501");
  });

  test("16. anon cannot read any of the four new tables directly", async () => {
    // Denial is asserted purely from the grant, not from row content —
    // an empty table would deny anon identically, so no data is needed
    // in the other three tables here.
    await freshIssuance();

    for (const table of [
      "applicant_belehrungen",
      "belehrung_returns",
      "belehrung_send_attempts",
      "belehrung_return_tokens",
    ] as const) {
      const { data, error } = await anonClient.from(table).select("id").limit(1);
      // No grant exists for anon at all on these tables — PostgREST
      // reports this as an explicit permission error, not a silent
      // empty result (which is what an RLS-policy-only denial with an
      // existing grant would look like).
      expect(error).not.toBeNull();
      expect(error!.code).toBe("42501");
      expect(data).toBeNull();
    }
  });
});
