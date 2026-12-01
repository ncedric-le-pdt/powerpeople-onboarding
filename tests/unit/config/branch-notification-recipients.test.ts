import { describe, expect, test, vi } from "vitest";
import { resolveBranchNotificationRecipient } from "@/lib/config/branch-notification-recipients";
import { BRANCH_VALUES } from "@/lib/data/branches";

vi.mock("server-only", () => ({}));

describe("branch notification recipients", () => {
  test("each branch has exactly its own mailbox", () => {
    expect(Object.fromEntries(BRANCH_VALUES.map((b) => [b, resolveBranchNotificationRecipient(b)]))).toEqual({
      Mannheim: "mannheim@power-people.eu",
      Hannover: "hannover@power-people.eu",
      Stuttgart: "stuttgart@power-people.eu",
      Frankfurt: "frankfurt@power-people.eu",
      Berlin: "berlin@power-people.eu",
      Hamburg: "hamburg@power-people.eu",
    });
  });

  test.each(["Bremen", "hamburg", "", "toString", "__proto__"])("%j has no recipient and no fallback", (branch) => {
    expect(resolveBranchNotificationRecipient(branch)).toBeNull();
  });
});
