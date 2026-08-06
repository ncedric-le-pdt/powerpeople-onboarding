import type { PostgrestError, PostgrestSingleResponse } from "@supabase/supabase-js";

// Deliberately framework-agnostic (Ticket 5.12.5): plain thrown Errors,
// not vitest's `expect()`. This module is imported transitively by
// tests/helpers/applicant-fixtures.ts, which the E2E suite also needs
// (to create synthetic applicants via the real RPCs, exactly like the
// RPC integration suite does) — Playwright's own test runner cannot
// load a module that imports "vitest" (its ESM-only build throws when
// require()'d). A thrown Error still fails a Vitest test exactly like
// an assertion would (Vitest fails a test on any uncaught throw), so
// this is behavior-preserving for the existing 234 RPC integration
// tests, just no longer coupled to a specific test framework's
// assertion library.

/**
 * Asserts an RPC call failed with a specific Postgres error code
 * (P0002 not-found, P0003 state-conflict, P0004 validation, or a raw
 * Postgres SQLSTATE like 42501 for permission-denied) and returns the
 * error for any further assertions. Every RPC in this schema raises
 * exceptions with `using errcode = 'P00xx'` — see each migration's own
 * comments for the convention.
 */
export function expectRpcError(
  result: PostgrestSingleResponse<unknown>,
  expectedCode: string,
): PostgrestError {
  if (result.error === null) {
    throw new Error(`expected an RPC error with code ${expectedCode}, got success`);
  }
  const error = result.error;
  if (error.code !== expectedCode) {
    throw new Error(`expected RPC error code ${expectedCode}, got ${error.code}`);
  }
  return error;
}

/** Asserts an RPC call succeeded (no error) and returns its data. */
export function expectRpcSuccess<T>(result: PostgrestSingleResponse<T>): T {
  if (result.error !== null) {
    throw new Error(`expected RPC success, got error: ${result.error.message}`);
  }
  if (result.data === null) {
    throw new Error("expected RPC success with non-null data, got null data");
  }
  return result.data;
}

/**
 * Asserts a Supabase client call (RPC or table access) was denied by
 * grants/RLS — Postgres reports this as SQLSTATE 42501
 * ("permission denied"). Used for every anon/authenticated denial
 * assertion in tests/integration/database/permissions.test.ts and
 * inline per-RPC "anon denied" cases.
 */
export function expectPermissionDenied(result: PostgrestSingleResponse<unknown>): void {
  if (result.error === null) {
    throw new Error("expected a permission-denied error, got success");
  }
  if (result.error.code !== "42501") {
    throw new Error(`expected permission-denied error code 42501, got ${result.error.code}`);
  }
}
