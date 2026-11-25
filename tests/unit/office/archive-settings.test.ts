import { beforeEach, describe, expect, test, vi } from "vitest";

const { maybeSingle, eq, select, from } = vi.hoisted(() => {
  const maybeSingle = vi.fn();
  const eq = vi.fn(() => ({ maybeSingle }));
  const select = vi.fn(() => ({ eq }));
  const from = vi.fn(() => ({ select }));
  return { maybeSingle, eq, select, from };
});
vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ from }) }));

import { isRetentionHandoffEnabled } from "@/lib/office/archive-settings";

beforeEach(() => {
  maybeSingle.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("isRetentionHandoffEnabled", () => {
  test("reads exactly the retention_handoff_enabled setting", async () => {
    maybeSingle.mockResolvedValue({ data: { value: "true" }, error: null });
    expect(await isRetentionHandoffEnabled()).toBe(true);
    expect(from).toHaveBeenCalledWith("applicant_lifecycle_settings");
    expect(select).toHaveBeenCalledWith("value");
    expect(eq).toHaveBeenCalledWith("key", "retention_handoff_enabled");
  });

  test.each([["false"], ["0"], ["TRUE"]])("%s counts as off", async (value) => {
    maybeSingle.mockResolvedValue({ data: { value }, error: null });
    expect(await isRetentionHandoffEnabled()).toBe(false);
  });

  test("a missing row or a read error fails closed and logs only a code", async () => {
    maybeSingle.mockResolvedValue({ data: null, error: null });
    expect(await isRetentionHandoffEnabled()).toBe(false);
    maybeSingle.mockResolvedValue({ data: null, error: { code: "42501", message: "secret detail" } });
    expect(await isRetentionHandoffEnabled()).toBe(false);
    expect(console.error).toHaveBeenCalledWith("Failed to read retention handoff setting", { code: "42501" });
  });
});
