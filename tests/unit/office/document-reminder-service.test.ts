import { beforeEach, describe, expect, test, vi } from "vitest";
import {
  getOfficeApplicantDocumentReminders,
  listOfficeDocumentReminderHistory,
  parseDocumentReminderHistoryPage,
} from "@/lib/office/document-reminder-service";

// Pure unit tests — no real network/database. Same mocking convention as
// tests/unit/office/export-history-service.test.ts.
const { rpcMock } = vi.hoisted(() => ({ rpcMock: vi.fn() }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({ rpc: rpcMock }),
}));

const APPLICANT_ID = "11111111-1111-1111-1111-111111111111";

describe("getOfficeApplicantDocumentReminders", () => {
  beforeEach(() => {
    rpcMock.mockReset();
  });

  test("maps rows to the camelCase DTO, resolving document_type strings to display labels and leaving out retired types (Ticket P1)", async () => {
    rpcMock.mockResolvedValue({
      data: [
        {
          reminder_id: "rrrrrrrr-1111-1111-1111-111111111111",
          reminder_type: "automatic_reminder",
          status: "sent",
          sent_by_name: null,
          recipient_email: "anna@example.invalid",
          missing_document_types: ["identity_document", "infection_protection_instruction"],
          created_at: "2026-08-16T10:00:00Z",
          sent_at: "2026-08-16T10:00:00Z",
        },
      ],
      error: null,
    });

    const result = await getOfficeApplicantDocumentReminders(APPLICANT_ID, "Mannheim");

    expect(result).toEqual([
      {
        reminderId: "rrrrrrrr-1111-1111-1111-111111111111",
        reminderType: "automatic_reminder",
        status: "sent",
        sentByName: null,
        recipientEmail: "anna@example.invalid",
        missingDocumentLabels: ["Infektionsschutzbelehrung"],
        createdAt: "2026-08-16T10:00:00Z",
        sentAt: "2026-08-16T10:00:00Z",
      },
    ]);
    expect(rpcMock).toHaveBeenCalledWith("office_get_applicant_document_reminders", {
      p_applicant_id: APPLICANT_ID,
      p_office_branch: "Mannheim",
    });
  });

  test("a still-claimed row maps through with a null sentAt, not a crash", async () => {
    rpcMock.mockResolvedValue({
      data: [
        {
          reminder_id: "rrrrrrrr-3333-3333-3333-333333333333",
          reminder_type: "automatic_reminder",
          status: "claimed",
          sent_by_name: null,
          recipient_email: "anna@example.invalid",
          missing_document_types: ["identity_document", "infection_protection_instruction"],
          created_at: "2026-08-16T10:00:00Z",
          sent_at: null,
        },
      ],
      error: null,
    });

    const result = await getOfficeApplicantDocumentReminders(APPLICANT_ID, "Mannheim");

    expect(result[0].status).toBe("claimed");
    expect(result[0].sentAt).toBeNull();
  });

  test("returns an empty array for an applicant with no reminders yet — not an error", async () => {
    rpcMock.mockResolvedValue({ data: [], error: null });

    const result = await getOfficeApplicantDocumentReminders(APPLICANT_ID, "Mannheim");

    expect(result).toEqual([]);
  });

  test("an RPC error throws a generic error, never the raw backend detail", async () => {
    rpcMock.mockResolvedValue({
      data: null,
      error: { code: "UNKNOWN", message: "internal detail, must never leak" },
    });

    await expect(getOfficeApplicantDocumentReminders(APPLICANT_ID, "Mannheim")).rejects.toThrow(
      "Failed to load office applicant document reminders",
    );
  });
});

describe("listOfficeDocumentReminderHistory", () => {
  beforeEach(() => {
    rpcMock.mockReset();
  });

  test("maps a found page to the camelCase DTO, including applicant identity and sender", async () => {
    rpcMock.mockResolvedValue({
      data: [
        {
          items: [
            {
              reminder_id: "rrrrrrrr-1111-1111-1111-111111111111",
              applicant_id: APPLICANT_ID,
              first_name: "Anna",
              last_name: "Muster",
              reminder_type: "office_missing_documents_request",
              status: "sent",
              recipient_email: "anna@example.invalid",
              missing_document_types: ["identity_document", "infection_protection_instruction"],
              sent_by_name: "Sabine Büro",
              created_at: "2026-08-16T10:00:00Z",
              sent_at: "2026-08-16T10:00:00Z",
            },
          ],
          total_count: 1,
        },
      ],
      error: null,
    });

    const result = await listOfficeDocumentReminderHistory("Mannheim", 1, 25);

    expect(result).toEqual({
      items: [
        {
          reminderId: "rrrrrrrr-1111-1111-1111-111111111111",
          applicantId: APPLICANT_ID,
          firstName: "Anna",
          lastName: "Muster",
          reminderType: "office_missing_documents_request",
          status: "sent",
          recipientEmail: "anna@example.invalid",
          missingDocumentLabels: ["Infektionsschutzbelehrung"],
          sentByName: "Sabine Büro",
          createdAt: "2026-08-16T10:00:00Z",
          sentAt: "2026-08-16T10:00:00Z",
        },
      ],
      totalCount: 1,
      page: 1,
      pageSize: 25,
    });
    expect(rpcMock).toHaveBeenCalledWith("office_list_document_reminder_history", {
      p_page: 1,
      p_page_size: 25,
      p_office_branch: "Mannheim",
      p_search: null,
    });
  });

  test("defaults to page 1 / page size 25 when called with no arguments", async () => {
    rpcMock.mockResolvedValue({ data: [{ items: [], total_count: 0 }], error: null });

    await listOfficeDocumentReminderHistory("Mannheim");

    expect(rpcMock).toHaveBeenCalledWith("office_list_document_reminder_history", {
      p_page: 1,
      p_page_size: 25,
      p_office_branch: "Mannheim",
      p_search: null,
    });
  });

  test("an empty page (e.g. no reminders sent anywhere yet) is a normal result, not an error", async () => {
    rpcMock.mockResolvedValue({ data: [{ items: [], total_count: 0 }], error: null });

    const result = await listOfficeDocumentReminderHistory("Mannheim", 1, 25);

    expect(result.items).toEqual([]);
    expect(result.totalCount).toBe(0);
  });

  test("an RPC error throws a generic error, never the raw backend detail", async () => {
    rpcMock.mockResolvedValue({
      data: null,
      error: { code: "UNKNOWN", message: "internal detail, must never leak" },
    });

    await expect(listOfficeDocumentReminderHistory("Mannheim", 1, 25)).rejects.toThrow(
      "Failed to list office document reminder history",
    );
  });

  test("a response missing the guaranteed one-row shape throws, rather than silently returning empty", async () => {
    rpcMock.mockResolvedValue({ data: [], error: null });

    await expect(listOfficeDocumentReminderHistory("Mannheim", 1, 25)).rejects.toThrow(
      "Failed to list office document reminder history",
    );
  });

  test("total_count arriving as a string (Postgres bigint) is coerced to a number", async () => {
    rpcMock.mockResolvedValue({ data: [{ items: [], total_count: "42" }], error: null });

    const result = await listOfficeDocumentReminderHistory("Mannheim", 1, 25);

    expect(result.totalCount).toBe(42);
  });
});

describe("parseDocumentReminderHistoryPage", () => {
  test("undefined falls back to page 1", () => {
    expect(parseDocumentReminderHistoryPage(undefined)).toBe(1);
  });

  test("a valid numeric string is parsed", () => {
    expect(parseDocumentReminderHistoryPage("3")).toBe(3);
  });

  test("takes the first value of an array param", () => {
    expect(parseDocumentReminderHistoryPage(["2", "5"])).toBe(2);
  });

  test("a non-numeric value falls back to page 1", () => {
    expect(parseDocumentReminderHistoryPage("not-a-number")).toBe(1);
  });

  test("zero falls back to page 1 (pages are 1-indexed)", () => {
    expect(parseDocumentReminderHistoryPage("0")).toBe(1);
  });

  test("a negative value falls back to page 1", () => {
    expect(parseDocumentReminderHistoryPage("-3")).toBe(1);
  });
});
