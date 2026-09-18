import "server-only";
import type { ZvooveCandidate } from "../schemas/candidate";

export type PersonalnummerResolution = { resolved: true; personalnummer: string } | { resolved: false };

/**
 * The single, isolated boundary that decides a candidate's business
 * Personalnummer. Nothing outside this function may ever read
 * `candidate.id` (the Zvoove API resource id) and treat it as the
 * Personalnummer — that assumption is exactly what T3 established is
 * unverified (observed equality on tested records only, never
 * documented), and every caller of this function must remain correct
 * regardless of how it eventually turns out.
 *
 * No legitimate resolution mechanism is confirmed today, so this
 * fails closed: `{ resolved: false }`, always. It does not derive a
 * value from `candidate.id`, does not make any additional Zvoove call,
 * and does not persist anything — a caller that receives
 * `{ resolved: false }` must leave the candidate in (or move it to)
 * `personalnummer_unresolved` and never invent an identity.
 *
 * Tests mock this module directly (matching this codebase's existing
 * `vi.mock("@/lib/zvoove/...")` convention) to supply a resolved
 * Personalnummer, so the rest of the import pipeline — validation, the
 * atomic import RPC, idempotency, the state machine — can be built and
 * tested today without depending on which real mechanism this
 * eventually becomes.
 */
export async function resolvePersonalnummer(
  candidate: ZvooveCandidate,
): Promise<PersonalnummerResolution> {
  void candidate;
  return { resolved: false };
}
