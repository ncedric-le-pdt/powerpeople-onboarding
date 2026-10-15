import { describe, expect, test } from "vitest";
import { RECEIPT_GENERATOR_VERSION, renderSubmissionReceipt } from "@/lib/receipt/render";
import { SnapshotIntegrityError, parseStoredSnapshot } from "@/lib/receipt/snapshot";
import { extractPdfText } from "../../helpers/pdf-text";
import { buildSnapshotFixture, toStoredEvidence, type SnapshotFixtureOptions } from "../../helpers/receipt-snapshot-fixture";

const squash = (text: string) => text.replace(/\s+/g, "");

async function render(options: SnapshotFixtureOptions = {}) {
  const stored = toStoredEvidence(buildSnapshotFixture(options));
  const bytes = await renderSubmissionReceipt(parseStoredSnapshot(stored), {
    submissionId: stored.submissionId,
    snapshotSha256: stored.snapshotSha256,
  });
  return { bytes, stored };
}

const v2 = (network: Record<string, unknown>): SnapshotFixtureOptions => ({
  mutate: (snapshot) => {
    (snapshot as Record<string, unknown>).schema = "submission-snapshot/2";
    (snapshot as Record<string, unknown>).network = network;
  },
});

const COLLECTED = {
  status: "collected",
  reason: null,
  client_ip: "203.0.113.7",
  ip_source: "nginx_x_real_ip",
  user_agent: "TestBrowser/1.0 (Synthetic)",
  user_agent_status: "present",
  user_agent_truncated: false,
  captured_at: "2026-10-14T08:30:15.123456Z",
};

describe("network evidence in the receipt", () => {
  test("a /1 snapshot still reads 'Nicht erhoben' and prints no network values", async () => {
    const { bytes } = await render();
    const text = squash(await extractPdfText(bytes));
    expect(text).toContain(squash("Netzwerkdaten (IP-Adresse, Browser)Nicht erhoben"));
    expect(text).not.toContain(squash("Nicht verfügbar"));
    expect(text).not.toContain(squash("vom Server aufgezeichnet"));
  });

  test("collected: prints the address and User-Agent, who asserted them, and that they do not identify a person", async () => {
    const { bytes } = await render(v2(COLLECTED));
    const text = squash(await extractPdfText(bytes));
    expect(text).toContain("203.0.113.7");
    expect(text).toContain(squash("TestBrowser/1.0 (Synthetic)"));
    expect(text).toContain(squash("Vom Browser selbst angegeben, nicht überprüft"));
    expect(text).toContain(squash("Vom Server aufgezeichnet"));
    expect(text).toContain(squash("belegen nicht die Identität"));
    expect(text).not.toContain(squash("Nicht erhoben"));
  });

  test("collected IPv6 and a truncated User-Agent are shown as such", async () => {
    const { bytes } = await render(v2({ ...COLLECTED, client_ip: "2001:db8::1", user_agent_truncated: true }));
    const text = squash(await extractPdfText(bytes));
    expect(text).toContain("2001:db8::1");
    expect(text).toContain("(gekürzt)");
  });

  test("unavailable: says so with the reason, prints no address and is not 'Nicht erhoben'", async () => {
    for (const [reason, sentence] of [
      ["ip_missing", "keine IP-Adresse übermittelt"],
      ["ip_invalid", "ungültig und wurde nicht gespeichert"],
    ] as const) {
      const { bytes } = await render(
        v2({
          ...COLLECTED,
          status: "unavailable",
          reason,
          client_ip: null,
          ip_source: null,
          user_agent: null,
          user_agent_status: "absent",
        }),
      );
      const text = squash(await extractPdfText(bytes));
      expect(text).toContain(squash("Nicht verfügbar"));
      expect(text).toContain(squash(sentence));
      expect(text).not.toContain(squash("Nicht erhoben"));
      expect(text).not.toContain("203.0.113.7");
    }
  });

  test("an absent or invalid User-Agent is stated, never invented", async () => {
    const absent = squash(await extractPdfText((await render(v2({ ...COLLECTED, user_agent: null, user_agent_status: "absent" }))).bytes));
    expect(absent).toContain(squash("Nicht übermittelt"));
    const invalid = squash(await extractPdfText((await render(v2({ ...COLLECTED, user_agent: null, user_agent_status: "invalid" }))).bytes));
    expect(invalid).toContain(squash("Ungültig (nicht gespeichert)"));
  });

  test("rendering is deterministic for /2 snapshots", async () => {
    const first = await render(v2(COLLECTED));
    const second = await render(v2(COLLECTED));
    expect(Buffer.from(first.bytes).equals(Buffer.from(second.bytes))).toBe(true);
    expect(RECEIPT_GENERATOR_VERSION).toBe("receipt-pdf/2");
  });

  test("a /1 snapshot claiming collected evidence, or a /2 snapshot without it, is refused as malformed", () => {
    const fake = (schema: string, network: Record<string, unknown>) =>
      toStoredEvidence(
        buildSnapshotFixture({
          mutate: (snapshot) => {
            (snapshot as Record<string, unknown>).schema = schema;
            (snapshot as Record<string, unknown>).network = network;
          },
        }),
      );
    expect(() => parseStoredSnapshot(fake("submission-snapshot/1", COLLECTED))).toThrow(SnapshotIntegrityError);
    expect(() =>
      parseStoredSnapshot(fake("submission-snapshot/2", { status: "not_collected", reason: "policy_pending" })),
    ).toThrow(SnapshotIntegrityError);
  });
});
