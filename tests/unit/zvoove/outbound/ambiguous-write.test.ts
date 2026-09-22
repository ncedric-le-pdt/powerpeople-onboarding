import { describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { reconcileAmbiguousWrite } from "@/lib/zvoove/outbound/ambiguous-write";

type Item = { id: number };

const BEFORE: Item[] = [{ id: 1 }, { id: 2 }];

describe("reconcileAmbiguousWrite — Ticket T11 fail-closed rules A-E", () => {
  test("A: exactly one new identifier + checksum match -> success", async () => {
    const result = await reconcileAmbiguousWrite<Item, number>({
      before: BEFORE,
      keyOf: (item) => String(item.id),
      listCurrent: async () => [...BEFORE, { id: 3 }],
      verify: async () => true,
      identityOf: (item) => item.id,
    });

    expect(result).toEqual({ outcome: "success", identity: 3 });
  });

  test("B: exactly one new identifier + checksum mismatch -> reconciliation_required, never success", async () => {
    const result = await reconcileAmbiguousWrite<Item, number>({
      before: BEFORE,
      keyOf: (item) => String(item.id),
      listCurrent: async () => [...BEFORE, { id: 3 }],
      verify: async () => false,
      identityOf: (item) => item.id,
    });

    expect(result).toEqual({ outcome: "reconciliation_required" });
  });

  test("C: multiple new identifiers -> reconciliation_required", async () => {
    const verify = vi.fn();
    const result = await reconcileAmbiguousWrite<Item, number>({
      before: BEFORE,
      keyOf: (item) => String(item.id),
      listCurrent: async () => [...BEFORE, { id: 3 }, { id: 4 }],
      verify,
      identityOf: (item) => item.id,
    });

    expect(result).toEqual({ outcome: "reconciliation_required" });
    // Genuinely ambiguous which (if any) is this write's own result — no
    // content is ever downloaded/checksummed for a ambiguous multi-match.
    expect(verify).not.toHaveBeenCalled();
  });

  test("D: zero new identifiers is NEVER treated as proof of failure — ends at reconciliation_required, not failed, even after every bounded recheck", async () => {
    const listCurrent = vi.fn().mockResolvedValue(BEFORE);
    const result = await reconcileAmbiguousWrite<Item, number>({
      before: BEFORE,
      keyOf: (item) => String(item.id),
      listCurrent,
      verify: async () => true,
      identityOf: (item) => item.id,
      maxRechecks: 2,
      delayMs: 0,
    });

    expect(result).toEqual({ outcome: "reconciliation_required" });
    // Initial attempt + 2 bounded rechecks = 3 total list calls.
    expect(listCurrent).toHaveBeenCalledTimes(3);
  });

  test("D: a delayed success within the bounded recheck window IS still confirmed as success (rechecks exist to absorb ordinary list lag)", async () => {
    let call = 0;
    const result = await reconcileAmbiguousWrite<Item, number>({
      before: BEFORE,
      keyOf: (item) => String(item.id),
      listCurrent: async () => {
        call += 1;
        return call < 3 ? BEFORE : [...BEFORE, { id: 3 }];
      },
      verify: async () => true,
      identityOf: (item) => item.id,
      maxRechecks: 3,
      delayMs: 0,
    });

    expect(result).toEqual({ outcome: "success", identity: 3 });
  });

  test("E: the re-list call itself failing -> reconciliation_required, no further rechecks attempted", async () => {
    const listCurrent = vi.fn().mockResolvedValue(null);
    const result = await reconcileAmbiguousWrite<Item, number>({
      before: BEFORE,
      keyOf: (item) => String(item.id),
      listCurrent,
      verify: async () => true,
      identityOf: (item) => item.id,
      maxRechecks: 3,
      delayMs: 0,
    });

    expect(result).toEqual({ outcome: "reconciliation_required" });
    expect(listCurrent).toHaveBeenCalledTimes(1);
  });

  test("a failed content-read during verify (null) is treated the same as a mismatch — reconciliation_required, never success", async () => {
    const result = await reconcileAmbiguousWrite<Item, number>({
      before: BEFORE,
      keyOf: (item) => String(item.id),
      listCurrent: async () => [...BEFORE, { id: 3 }],
      verify: async () => null,
      identityOf: (item) => item.id,
    });

    expect(result).toEqual({ outcome: "reconciliation_required" });
  });
});
