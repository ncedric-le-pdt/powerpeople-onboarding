import { beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { sessionMock, createMock, retryMock, resolveMock, snapshotMock } = vi.hoisted(() => ({
  snapshotMock: vi.fn(),
  sessionMock: vi.fn(),
  createMock: vi.fn(),
  retryMock: vi.fn(),
  resolveMock: vi.fn(),
}));

vi.mock("@/lib/office/session", () => ({ verifyOfficeSession: sessionMock }));
vi.mock("@/lib/office/information-request-service", () => ({
  createOfficeInformationRequest: createMock,
  retryOfficeInformationRequestDelivery: retryMock,
  resolveOfficeInformationRequest: resolveMock,
  getOfficeInformationRequestSnapshot: snapshotMock,
}));

import {
  createInformationRequestAction,
  resolveInformationRequestAction,
  retryInformationRequestDeliveryAction,
} from "@/app/office/(dashboard)/applicants/[applicantId]/actions";

const APPLICANT = "11111111-1111-4111-8111-111111111111";
const REQUEST = "44444444-4444-4444-8444-444444444444";
const USER = "33333333-3333-4333-8333-333333333333";

beforeEach(() => {
  sessionMock.mockReset();
  createMock.mockReset();
  retryMock.mockReset();
  resolveMock.mockReset();
  snapshotMock.mockReset();
});

describe("information request actions — security boundary", () => {
  test("without a valid Office session nothing is called", async () => {
    sessionMock.mockResolvedValue({ valid: false });

    expect(await createInformationRequestAction(APPLICANT, "Frage", "key")).toMatchObject({ success: false });
    expect(await retryInformationRequestDeliveryAction(APPLICANT, REQUEST)).toMatchObject({ success: false });
    expect(await resolveInformationRequestAction(APPLICANT, REQUEST)).toMatchObject({ success: false });
    expect(createMock).not.toHaveBeenCalled();
    expect(retryMock).not.toHaveBeenCalled();
    expect(resolveMock).not.toHaveBeenCalled();
  });

  test("user and branch always come from the session, never from the arguments", async () => {
    sessionMock.mockResolvedValue({ valid: true, userId: USER, branch: "Hannover" });
    createMock.mockResolvedValue({ success: true });
    retryMock.mockResolvedValue({ success: true });
    resolveMock.mockResolvedValue({ success: true });

    await createInformationRequestAction(APPLICANT, "Frage", "key-1");
    await retryInformationRequestDeliveryAction(APPLICANT, REQUEST);
    await resolveInformationRequestAction(APPLICANT, REQUEST);

    expect(createMock).toHaveBeenCalledWith({ applicantId: APPLICANT, message: "Frage", requestKey: "key-1", officeUserId: USER, officeBranch: "Hannover" });
    expect(retryMock).toHaveBeenCalledWith({ applicantId: APPLICANT, requestId: REQUEST, officeUserId: USER, officeBranch: "Hannover" });
    expect(resolveMock).toHaveBeenCalledWith({ applicantId: APPLICANT, requestId: REQUEST, officeUserId: USER, officeBranch: "Hannover" });
  });

  test("malformed ids, keys and message types never reach the service", async () => {
    sessionMock.mockResolvedValue({ valid: true, userId: USER, branch: "Mannheim" });

    expect(await createInformationRequestAction("nope", "Frage", "key")).toMatchObject({ success: false });
    expect(await createInformationRequestAction(APPLICANT, "Frage", "  ")).toMatchObject({ success: false });
    expect(await createInformationRequestAction(APPLICANT, "Frage", "k".repeat(201))).toMatchObject({ success: false });
    expect(await createInformationRequestAction(APPLICANT, 42 as unknown as string, "key")).toMatchObject({ success: false });
    expect(await retryInformationRequestDeliveryAction(APPLICANT, "nope")).toMatchObject({ success: false });
    expect(await resolveInformationRequestAction("nope", REQUEST)).toMatchObject({ success: false });
    expect(createMock).not.toHaveBeenCalled();
    expect(retryMock).not.toHaveBeenCalled();
    expect(resolveMock).not.toHaveBeenCalled();
  });
});

describe("information request actions — fresh history after a mutation", () => {
  const SNAPSHOT = { requests: [], fetchedAt: 1234 };

  test("a successful mutation returns the history as it is now", async () => {
    sessionMock.mockResolvedValue({ valid: true, userId: USER, branch: "Mannheim" });
    snapshotMock.mockResolvedValue(SNAPSHOT);
    createMock.mockResolvedValue({ success: true, requestId: REQUEST, delivery: "sent", workflow: null });
    retryMock.mockResolvedValue({ success: true, delivery: "sent" });
    resolveMock.mockResolvedValue({ success: true });

    expect(await createInformationRequestAction(APPLICANT, "Frage", "key")).toMatchObject({ success: true, snapshot: SNAPSHOT });
    expect(await retryInformationRequestDeliveryAction(APPLICANT, REQUEST)).toMatchObject({ success: true, snapshot: SNAPSHOT });
    expect(await resolveInformationRequestAction(APPLICANT, REQUEST)).toMatchObject({ success: true, snapshot: SNAPSHOT });
    expect(snapshotMock).toHaveBeenCalledWith(APPLICANT, "Mannheim");
  });

  test("a failed re-read does not turn a successful mutation into a failure", async () => {
    sessionMock.mockResolvedValue({ valid: true, userId: USER, branch: "Mannheim" });
    snapshotMock.mockRejectedValue(new Error("read failed"));
    resolveMock.mockResolvedValue({ success: true });
    expect(await resolveInformationRequestAction(APPLICANT, REQUEST)).toEqual({ success: true, snapshot: null });
  });

  test("a failed mutation returns its error and reads nothing", async () => {
    sessionMock.mockResolvedValue({ valid: true, userId: USER, branch: "Mannheim" });
    resolveMock.mockResolvedValue({ success: false, error: "Fehler" });
    expect(await resolveInformationRequestAction(APPLICANT, REQUEST)).toEqual({ success: false, error: "Fehler" });
    expect(snapshotMock).not.toHaveBeenCalled();
  });
});

