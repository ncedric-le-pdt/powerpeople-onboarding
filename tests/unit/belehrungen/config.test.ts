import { describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));

import {
  BELEHRUNGEN_LIVE_SENDING_UNLOCKED,
  getBelehrungenInvitationSettings,
  resolveBelehrungenSendMode,
} from "@/lib/belehrungen/config";

const env = (values: Record<string, string>) => values as unknown as NodeJS.ProcessEnv;

describe("send mode (production sending disabled by default)", () => {
  test("the source-level live-sending lock is open (approved for the production release)", () => {
    expect(BELEHRUNGEN_LIVE_SENDING_UNLOCKED).toBe(true);
  });

  test.each([[{}], [{ BELEHRUNGEN_SEND_MODE: "" }], [{ BELEHRUNGEN_SEND_MODE: "banana" }], [{ BELEHRUNGEN_SEND_MODE: "off" }]])(
    "defaults to off for %j",
    (values) => {
      expect(resolveBelehrungenSendMode(env(values))).toBe("off");
    },
  );

  test("preview is honoured, case-insensitively", () => {
    expect(resolveBelehrungenSendMode(env({ BELEHRUNGEN_SEND_MODE: " Preview " }))).toBe("preview");
  });

  test("live only when BELEHRUNGEN_SEND_MODE is explicitly live (the code lock is open)", () => {
    expect(resolveBelehrungenSendMode(env({ BELEHRUNGEN_SEND_MODE: "live" }))).toBe("live");
    expect(resolveBelehrungenSendMode(env({ BELEHRUNGEN_SEND_MODE: "LIVE" }))).toBe("live");
    expect(resolveBelehrungenSendMode(env({ BELEHRUNGEN_SEND_MODE: "livee" }))).toBe("off");
  });
});

describe("invitation settings", () => {
  test("defaults: 14 day links, 10 minute cooldown", () => {
    const settings = getBelehrungenInvitationSettings(env({}));
    expect(settings.ttlDays).toBe(14);
    expect(settings.cooldownSeconds).toBe(600);
    expect(settings.hourlyLimit).toBe(200);
  });

  test("is configurable and ignores out-of-range or malformed values", () => {
    expect(
      getBelehrungenInvitationSettings(
        env({ BELEHRUNGEN_INVITATION_TTL_DAYS: "7", BELEHRUNGEN_RESEND_COOLDOWN_MINUTES: "30", BELEHRUNGEN_HOURLY_SEND_LIMIT: "50" }),
      ),
    ).toEqual({ ttlDays: 7, cooldownSeconds: 1800, hourlyLimit: 50 });
    expect(
      getBelehrungenInvitationSettings(
        env({ BELEHRUNGEN_INVITATION_TTL_DAYS: "0", BELEHRUNGEN_RESEND_COOLDOWN_MINUTES: "-5", BELEHRUNGEN_HOURLY_SEND_LIMIT: "abc" }),
      ),
    ).toEqual({ ttlDays: 14, cooldownSeconds: 600, hourlyLimit: 200 });
    expect(getBelehrungenInvitationSettings(env({ BELEHRUNGEN_RESEND_COOLDOWN_MINUTES: "0" })).cooldownSeconds).toBe(0);
  });
});
