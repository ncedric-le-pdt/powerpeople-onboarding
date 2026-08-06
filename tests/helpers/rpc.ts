import { expect } from "vitest";
import type { PostgrestError, PostgrestSingleResponse } from "@supabase/supabase-js";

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
  expect(result.error, `expected an RPC error with code ${expectedCode}, got success`).not.toBeNull();
  const error = result.error as PostgrestError;
  expect(error.code).toBe(expectedCode);
  return error;
}

/** Asserts an RPC call succeeded (no error) and returns its data. */
export function expectRpcSuccess<T>(result: PostgrestSingleResponse<T>): T {
  expect(result.error, `expected RPC success, got error: ${result.error?.message}`).toBeNull();
  expect(result.data).not.toBeNull();
  return result.data as T;
}

/**
 * Asserts a Supabase client call (RPC or table access) was denied by
 * grants/RLS — Postgres reports this as SQLSTATE 42501
 * ("permission denied"). Used for every anon/authenticated denial
 * assertion in tests/integration/database/permissions.test.ts and
 * inline per-RPC "anon denied" cases.
 */
export function expectPermissionDenied(result: PostgrestSingleResponse<unknown>): void {
  expect(result.error, "expected a permission-denied error, got success").not.toBeNull();
  expect(result.error?.code).toBe("42501");
}
