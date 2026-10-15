import "server-only";
import type { BelehrungenSendMode } from "@/lib/belehrungen/invitation-types";

/**
 * Code-level lock on live sending. It is `false` and stays `false` until
 * the employee-facing flow (B3) is implemented, tested and explicitly
 * approved; flipping it is a deliberate source change reviewed in that
 * ticket's PR. Setting BELEHRUNGEN_SEND_MODE=live without it does NOT
 * send: the mode resolves to 'off'. The database independently refuses a
 * live claim unless belehrung_settings.live_sending_enabled is true.
 */
export const BELEHRUNGEN_LIVE_SENDING_UNLOCKED = false;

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
