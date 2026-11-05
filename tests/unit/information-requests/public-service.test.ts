import { createHash } from "node:crypto";
import { beforeEach, describe, expect, test, vi } from "vitest";

const { rpcMock } = vi.hoisted(() => ({ rpcMock: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ rpc: rpcMock }) }));

import { lookupInformationRequest, submitInformationRequestAnswer } from "@/lib/information-requests/public-service";
import { generateResumeToken } from "@/lib/applicants/tokens";

const TOKEN = generateResumeToken();
const HASH = createHash("sha256").update(TOKEN).digest("hex");

let errorSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  rpcMock.mockReset();
  errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
});

describe("lookupInformationRequest", () => {
  test("sends only the hash of the token to the database", async () => {
    rpcMock.mockResolvedValue({ data: [{ outcome: "ok", message: "Frage", answered_at: null }], error: null });
    await expect(lookupInformationRequest(TOKEN)).resolves.toEqual({ outcome: "ok", message: "Frage" });
    expect(rpcMock).toHaveBeenCalledWith("information_request_lookup", { p_token_hash: HASH });
    expect(JSON.stringify(rpcMock.mock.calls)).not.toContain(TOKEN);
  });

  test("a malformed token never reaches the database", async () => {
    await expect(lookupInformationRequest("nope")).resolves.toEqual({ outcome: "invalid" });
    await expect(lookupInformationRequest("VORSCHAU-NICHT-GUELTIG")).resolves.toEqual({ outcome: "invalid" });
    expect(rpcMock).not.toHaveBeenCalled();
  });

  test.each([
    [{ outcome: "expired", message: null, answered_at: null }, { outcome: "expired" }],
    [{ outcome: "invalid", message: null, answered_at: null }, { outcome: "invalid" }],
    [{ outcome: "answered", message: null, answered_at: "2026-11-05T10:00:00Z" }, { outcome: "answered", answeredAt: "2026-11-05T10:00:00Z" }],
    [{ outcome: "surprise", message: "x", answered_at: null }, { outcome: "invalid" }],
  ])("maps %j", async (row, expected) => {
    rpcMock.mockResolvedValue({ data: [row], error: null });
    await expect(lookupInformationRequest(TOKEN)).resolves.toEqual(expected);
  });

  test("a database failure is an error state, logged without the token", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { code: "XX000", message: `boom ${TOKEN}` } });
    await expect(lookupInformationRequest(TOKEN)).resolves.toEqual({ outcome: "error" });
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(TOKEN);
  });
});

describe("submitInformationRequestAnswer", () => {
  test("stores the trimmed answer for the token's hash", async () => {
    rpcMock.mockResolvedValue({ data: [{ outcome: "submitted", answered_at: "2026-11-05T10:00:00Z" }], error: null });
    await expect(submitInformationRequestAnswer(TOKEN, "  Meine Antwort \n")).resolves.toEqual({
      outcome: "submitted",
      answeredAt: "2026-11-05T10:00:00Z",
    });
    expect(rpcMock).toHaveBeenCalledWith("information_request_submit_answer", { p_token_hash: HASH, p_answer: "Meine Antwort" });
  });

  test("rejects empty, whitespace-only, non-string and over-long answers before the database", async () => {
    await expect(submitInformationRequestAnswer(TOKEN, "")).resolves.toEqual({ outcome: "empty" });
    await expect(submitInformationRequestAnswer(TOKEN, " \n\t ")).resolves.toEqual({ outcome: "empty" });
    await expect(submitInformationRequestAnswer(TOKEN, undefined)).resolves.toEqual({ outcome: "empty" });
    await expect(submitInformationRequestAnswer(TOKEN, "x".repeat(5001))).resolves.toEqual({ outcome: "too_long" });
    await expect(submitInformationRequestAnswer("short", "Antwort")).resolves.toEqual({ outcome: "invalid" });
    expect(rpcMock).not.toHaveBeenCalled();
  });

  test("a repeat after an answer is reported as already answered with the first timestamp", async () => {
    rpcMock.mockResolvedValue({ data: [{ outcome: "already_answered", answered_at: "2026-11-05T09:00:00Z" }], error: null });
    await expect(submitInformationRequestAnswer(TOKEN, "Zweite")).resolves.toEqual({
      outcome: "already_answered",
      answeredAt: "2026-11-05T09:00:00Z",
    });
  });

  test.each([
    ["expired", { outcome: "expired" }],
    ["invalid", { outcome: "invalid" }],
    ["invalid_answer", { outcome: "empty" }],
  ])("maps the database outcome %s", async (outcome, expected) => {
    rpcMock.mockResolvedValue({ data: [{ outcome, answered_at: null }], error: null });
    await expect(submitInformationRequestAnswer(TOKEN, "Antwort")).resolves.toEqual(expected);
  });

  test("a database failure is an error and loses nothing the caller still holds", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { code: "XX000", message: "boom" } });
    await expect(submitInformationRequestAnswer(TOKEN, "Antwort")).resolves.toEqual({ outcome: "error" });
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(TOKEN);
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain("Antwort");
  });
});
