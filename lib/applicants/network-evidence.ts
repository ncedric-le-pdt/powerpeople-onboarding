import { isIP } from "node:net";

// Network evidence of the final submission (EIN-03): the client IP address and the browser's
// User-Agent, read on the server at the moment of the final submission request.
//
// TRUST MODEL
//  * The only source of the address is `X-Real-IP`, which the production nginx sets for every
//    request from `$remote_addr` (it REPLACES any value the client sent). `X-Forwarded-For` is never
//    read: nginx appends to it, so its leftmost value is attacker-controlled.
//  * This holds only while nginx is the outermost proxy and the application is reachable only
//    through it (Next.js binds to 127.0.0.1). If that topology changes, switch collection off.
//  * Nothing here comes from the browser's form data. The submit action has no such parameter.
//  * The User-Agent is what the browser claims; it is recorded as such, never as identity.
//  * Neither value proves who submitted. Both are validated again, authoritatively, in the database.
//
// OFF BY DEFAULT: nothing is read unless SUBMISSION_NETWORK_EVIDENCE_ENABLED is exactly "true", and
// even then the database records it only after the owner has activated collection there.

export const NETWORK_EVIDENCE_ENV = "SUBMISSION_NETWORK_EVIDENCE_ENABLED";

/** Longest address text accepted (IPv6 with an embedded IPv4 part is at most 45 characters). */
export const MAX_IP_TEXT_LENGTH = 45;
/** Sent to the database, which bounds and flags the stored value (512 characters). */
export const MAX_USER_AGENT_SENT_LENGTH = 1024;

export type NetworkEvidenceInput = {
  clientIp: string | null;
  userAgent: string | null;
};

export function isNetworkEvidenceCollectionEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env[NETWORK_EVIDENCE_ENV] === "true";
}

export function extractNetworkEvidence(headers: { get(name: string): string | null }): NetworkEvidenceInput {
  const realIp = headers.get("x-real-ip")?.trim() ?? "";
  const clientIp = realIp !== "" && realIp.length <= MAX_IP_TEXT_LENGTH && isIP(realIp) !== 0 ? realIp : null;

  const rawUserAgent = headers.get("user-agent");
  const userAgent =
    rawUserAgent !== null && rawUserAgent.trim() !== "" ? rawUserAgent.slice(0, MAX_USER_AGENT_SENT_LENGTH) : null;

  return { clientIp, userAgent };
}
