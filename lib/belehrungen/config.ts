import "server-only";
import type { BelehrungenSendMode } from "@/lib/belehrungen/invitation-types";

/**
 * Code-level lock on live sending. Opened (`true`) by an explicitly approved
 * source change for the production release; this alone sends nothing.
 * Sending still requires BELEHRUNGEN_SEND_MODE=live in the environment AND
 * belehrung_settings.live_sending_enabled = true in the database (a live
 * claim raises P0005 otherwise). Automatic invitations additionally need
 * the go-live cutoff and automatic_invitations_enabled, both off by default.
 */
export const BELEHRUNGEN_LIVE_SENDING_UNLOCKED = true;

/**
 * 'off' (default, also for a missing, empty or unknown value), 'preview'
 * (no email, no usable link, no status change) or 'live'.
 */
export function resolveBelehrungenSendMode(env: NodeJS.ProcessEnv = process.env): BelehrungenSendMode {
  const raw = env.BELEHRUNGEN_SEND_MODE?.trim().toLowerCase();
  if (raw === "preview") return "preview";
  if (raw === "live") return BELEHRUNGEN_LIVE_SENDING_UNLOCKED ? "live" : "off";
  return "off";
}

function boundedInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (!raw || !/^\d{1,6}$/.test(raw.trim())) return fallback;
  const value = Number(raw.trim());
  return value >= min && value <= max ? value : fallback;
}

export type BelehrungenInvitationSettings = {
  /** Invitation link lifetime. */
  ttlDays: number;
  /** Minimum time between accepted resends/reminders for one employee. */
  cooldownSeconds: number;
  /** Sends one Office user may start per hour. */
  hourlyLimit: number;
};

export function getBelehrungenInvitationSettings(env: NodeJS.ProcessEnv = process.env): BelehrungenInvitationSettings {
  return {
    ttlDays: boundedInt(env.BELEHRUNGEN_INVITATION_TTL_DAYS, 14, 1, 60),
    cooldownSeconds: boundedInt(env.BELEHRUNGEN_RESEND_COOLDOWN_MINUTES, 10, 0, 1440) * 60,
    hourlyLimit: boundedInt(env.BELEHRUNGEN_HOURLY_SEND_LIMIT, 200, 1, 5000),
  };
}
