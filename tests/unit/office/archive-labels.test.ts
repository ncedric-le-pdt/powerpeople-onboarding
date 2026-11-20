import { describe, expect, test } from "vitest";
import { describeArchiveSource, describeRetentionStatus } from "@/lib/office/archive-labels";

describe("archive labels", () => {
  test("explains why a record is archived", () => {
    expect(describeArchiveSource("auto_export", null)).toBe("automatisch: keine Office-Aktivität");
    expect(describeArchiveSource("manual", "Doppelt")).toBe("manuell: Doppelt");
    expect(describeArchiveSource("manual", null)).toBe("manuell");
  });

  test("labels every retention status and falls back safely", () => {
    for (const s of ["archived_waiting", "due", "handed_off", "blocked_hold", "blocked_export"]) {
      expect(describeRetentionStatus(s)).not.toBe("Archiviert");
    }
    expect(describeRetentionStatus("unknown")).toBe("Archiviert");
  });
});
