import { describe, expect, test } from "vitest";
import { describeArchiveSource, describeHandoffStatus, describeOpenIssue, describeReviewStatus, describeRetentionStatus } from "@/lib/office/archive-labels";

describe("archive labels", () => {
  test("explains why a record is archived", () => {
    expect(describeArchiveSource("auto_export", null)).toBe("automatisch: keine Office-Aktivität");
    expect(describeArchiveSource("manual", "Doppelt")).toBe("manuell: Doppelt");
    expect(describeArchiveSource("auto_outcome", "Automatisch archiviert: Nicht angetreten")).toBe("automatisch: Nicht angetreten / Manuell erledigt");
    expect(describeArchiveSource("manual", null)).toBe("manuell");
  });

  test("labels every retention status and falls back safely", () => {
    for (const s of ["archived_waiting", "due", "handed_off", "blocked_hold", "blocked_export"]) {
      expect(describeRetentionStatus(s)).not.toBe("Archiviert");
    }
    expect(describeRetentionStatus("unknown")).toBe("Archiviert");
  });

  test("labels every review status and falls back to none", () => {
    expect(describeReviewStatus("open")).toBe("Prüfung offen");
    expect(describeReviewStatus("resolved")).toBe("Prüfung abgeschlossen");
    expect(describeReviewStatus("closed_by_restore")).toBe("Durch Wiederherstellung beendet");
    expect(describeReviewStatus("anything")).toBe("Keine Prüfung");
  });

  test("describes document issues and answered information requests", () => {
    const label = (type: string) => (type === "work_permit" ? "Arbeitserlaubnis" : type);
    expect(describeOpenIssue({ source: "document", documentType: "work_permit", reason: "missing" }, label)).toBe("Arbeitserlaubnis fehlt");
    expect(describeOpenIssue({ source: "document", documentType: "work_permit", reason: "rejected_by_lohn" }, label)).toBe(
      "Arbeitserlaubnis von Lohn abgelehnt, Ersatz fehlt",
    );
    expect(describeOpenIssue({ source: "information_request", documentType: null, reason: "answered_unresolved" }, label)).toBe(
      "Informationsanfrage beantwortet, Office-Aktion offen",
    );
    expect(describeOpenIssue({ source: "document", documentType: null, reason: "review" }, label)).toBe("Dokument hochgeladen, Prüfung offen");
  });

  test("labels the handoff status and never calls it a deletion release", () => {
    expect(describeHandoffStatus("ready_for_review")).toBe("Bereit zur Löschprüfung");
    expect(describeHandoffStatus("blocked_hold")).toBe("Gesperrt (Sperre aktiv)");
    expect(describeHandoffStatus("blocked_export")).toBe("Zurückgestellt (Export offen)");
    expect(describeHandoffStatus(null)).toBe("Noch nicht übergeben");
    expect(describeHandoffStatus("ready_for_review")).not.toMatch(/freigegeben|löschen/i);
  });
});
