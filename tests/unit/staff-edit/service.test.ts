import { beforeEach, describe, expect, test, vi } from "vitest";
import {
  getStaffEditState,
  listStaffChanges,
  loadStaffSection,
  saveStaffSection,
  staffBlockMessage,
} from "@/lib/staff-edit/service";
import { ZVOOVE_ALIGNMENT_REMINDER } from "@/lib/staff-edit/messages";

// Unit test: every RPC is mocked. "server-only" is neutralized because the
// real package throws outside a Next.js server bundle.
const { rpcMock } = vi.hoisted(() => ({ rpcMock: vi.fn() }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({ rpc: rpcMock }),
}));

const APPLICANT_ID = "11111111-1111-1111-1111-111111111111";
const USER_ID = "22222222-2222-2222-2222-222222222222";
const OFFICE = { userId: USER_ID, role: "office" as const, branch: "Mannheim" as const };
const LOHN = { userId: USER_ID, role: "lohn" as const };

const ADDRESS_STORED = {
  street: "Musterstraße",
  house_number: "12a",
  address_addition: null,
  postal_code: "10115",
  city: "Berlin",
  country: "Deutschland",
  contact_phone: "+49 151 23456789",
};

const ADDRESS_FORM = {
  street: "Neue Straße",
  houseNumber: "12a",
  addressAddition: "",
  postalCode: "10115",
  city: "Berlin",
  country: "Deutschland",
  contactPhone: "+49 151 23456789",
};

function mockSectionThenUpdate(updateRow: Record<string, unknown> | null, updateError: { code: string; hint?: string } | null = null) {
  rpcMock.mockImplementation(async (name: string) => {
    if (name === "staff_get_applicant_section") {
      return {
        data: [{ can_edit: true, block_reason: null, version: "2026-10-07T12:00:00.123456+00:00", values: ADDRESS_STORED }],
        error: null,
      };
    }
    if (name === "staff_update_applicant_profile") {
      return { data: updateRow === null ? null : [updateRow], error: updateError };
    }
    throw new Error(`unexpected rpc ${name}`);
  });
}

beforeEach(() => {
  rpcMock.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("saveStaffSection", () => {
  test("passes the session actor and the validated, database-shaped values — never anything else", async () => {
    mockSectionThenUpdate({ outcome: "saved", block_reason: null, changed_fields: ["street"] });

    const result = await saveStaffSection(OFFICE, APPLICANT_ID, "address", ADDRESS_FORM, "2026-10-07T12:00:00.123456+00:00");

    expect(result).toEqual({ success: true, outcome: "saved", changedLabels: ["Straße"], zvooveReminder: false });
    const updateCall = rpcMock.mock.calls.find(([name]) => name === "staff_update_applicant_profile");
    expect(updateCall?.[1]).toEqual({
      p_actor_user_id: USER_ID,
      p_actor_role: "office",
      p_office_branch: "Mannheim",
      p_applicant_id: APPLICANT_ID,
      p_section: "address",
      p_values: {
        street: "Neue Straße",
        house_number: "12a",
        address_addition: null,
        postal_code: "10115",
        city: "Berlin",
        country: "Deutschland",
        contact_phone: "+49 151 23456789",
      },
      p_expected_version: "2026-10-07T12:00:00.123456+00:00",
    });
  });

  test("Lohn calls carry no branch parameter, so they work on the schema before and after the role migration", async () => {
    mockSectionThenUpdate({ outcome: "saved", block_reason: null, changed_fields: ["street"] });

    await saveStaffSection(LOHN, APPLICANT_ID, "address", ADDRESS_FORM, "v");

    expect(rpcMock.mock.calls.length).toBeGreaterThan(0);
    for (const [, args] of rpcMock.mock.calls) {
      expect(args).not.toHaveProperty("p_office_branch");
    }
  });

  test("Lohn changing a Zvoove-relevant field gets the manual alignment reminder; it never calls anything but staff RPCs", async () => {
    mockSectionThenUpdate({ outcome: "saved", block_reason: null, changed_fields: ["street", "city"] });

    const result = await saveStaffSection(LOHN, APPLICANT_ID, "address", ADDRESS_FORM, "v");

    expect(result).toMatchObject({ success: true, zvooveReminder: true });
    expect(ZVOOVE_ALIGNMENT_REMINDER).toContain("Zvoove prüfen bzw. angleichen");
    for (const [name] of rpcMock.mock.calls) {
      expect(String(name)).toMatch(/^staff_/);
    }
  });

  test("Lohn changing only non-Zvoove fields gets no reminder", async () => {
    mockSectionThenUpdate({ outcome: "saved", block_reason: null, changed_fields: ["current_employer_name", "tax_id"] });

    const result = await saveStaffSection(LOHN, APPLICANT_ID, "address", ADDRESS_FORM, "v");

    expect(result).toMatchObject({ success: true, zvooveReminder: false });
  });

  test("Office never gets the reminder (its edits happen before the export)", async () => {
    mockSectionThenUpdate({ outcome: "saved", block_reason: null, changed_fields: ["street"] });

    const result = await saveStaffSection(OFFICE, APPLICANT_ID, "address", ADDRESS_FORM, "v");

    expect(result).toMatchObject({ success: true, zvooveReminder: false });
  });

  test("a no-op save is reported as such and gets no reminder", async () => {
    mockSectionThenUpdate({ outcome: "no_change", block_reason: null, changed_fields: [] });

    const result = await saveStaffSection(LOHN, APPLICANT_ID, "address", ADDRESS_FORM, "v");

    expect(result).toEqual({ success: true, outcome: "no_change", changedLabels: [], zvooveReminder: false });
  });

  test("a validation failure never reaches the database", async () => {
    mockSectionThenUpdate({ outcome: "saved", block_reason: null, changed_fields: [] });

    const result = await saveStaffSection(OFFICE, APPLICANT_ID, "address", { ...ADDRESS_FORM, contactPhone: "abc" }, "v");

    expect(result).toMatchObject({ success: false, kind: "validation" });
    expect(rpcMock.mock.calls.some(([name]) => name === "staff_update_applicant_profile")).toBe(false);
  });

  test("an unknown or system key in the payload is rejected before any write", async () => {
    mockSectionThenUpdate({ outcome: "saved", block_reason: null, changed_fields: [] });

    for (const extra of ["email", "nationality", "branch", "status", "iban"]) {
      const result = await saveStaffSection(OFFICE, APPLICANT_ID, "address", { ...ADDRESS_FORM, [extra]: "x" }, "v");
      expect(result, extra).toMatchObject({ success: false, kind: "validation" });
    }
    expect(rpcMock.mock.calls.some(([name]) => name === "staff_update_applicant_profile")).toBe(false);
  });

  test("an unknown section or malformed ids/versions are refused without any call", async () => {
    expect(await saveStaffSection(OFFICE, APPLICANT_ID, "applicants", ADDRESS_FORM, "v")).toMatchObject({ success: false, kind: "error" });
    expect(await saveStaffSection(OFFICE, "not-a-uuid", "address", ADDRESS_FORM, "v")).toMatchObject({ success: false, kind: "error" });
    expect(await saveStaffSection({ userId: "x", role: "office", branch: "Mannheim" }, APPLICANT_ID, "address", ADDRESS_FORM, "v")).toMatchObject({ success: false });
    expect(await saveStaffSection(OFFICE, APPLICANT_ID, "address", ADDRESS_FORM, "")).toMatchObject({ success: false, kind: "error" });
    expect(await saveStaffSection(OFFICE, APPLICANT_ID, "address", null, "v")).toMatchObject({ success: false, kind: "error" });
    expect(await saveStaffSection(OFFICE, APPLICANT_ID, "address", [], "v")).toMatchObject({ success: false, kind: "error" });
    expect(rpcMock).not.toHaveBeenCalled();
  });

  test("a stale form maps to the conflict message", async () => {
    mockSectionThenUpdate({ outcome: "conflict", block_reason: null, changed_fields: null });

    const result = await saveStaffSection(OFFICE, APPLICANT_ID, "address", ADDRESS_FORM, "v");

    expect(result).toMatchObject({ success: false, kind: "conflict" });
    expect((result as { message: string }).message).toMatch(/zwischenzeitlich geändert/);
  });

  test.each([
    ["exported_locked", "Bearbeitung nicht mehr möglich – bereits an Zvoove übertragen."],
    ["export_in_progress", "Bearbeitung derzeit nicht möglich – Übertragung zu Zvoove läuft."],
  ])("a database block (%s) is explained to the user", async (reason, message) => {
    mockSectionThenUpdate({ outcome: "blocked", block_reason: reason, changed_fields: null });

    const result = await saveStaffSection(OFFICE, APPLICANT_ID, "address", ADDRESS_FORM, "v");

    expect(result).toEqual({ success: false, kind: "blocked", message });
  });

  test("a database validation error maps to the matching field without echoing any value", async () => {
    mockSectionThenUpdate(null, { code: "P0004", hint: "contact_phone:invalid" });

    const result = await saveStaffSection(OFFICE, APPLICANT_ID, "address", ADDRESS_FORM, "v");

    expect(result).toEqual({
      success: false,
      kind: "validation",
      fieldErrors: { contactPhone: "Bitte überprüfen Sie diese Angabe." },
    });
  });

  test("an unexpected database error is generic and logs only its code, never a value", async () => {
    mockSectionThenUpdate(null, { code: "XX000" });
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await saveStaffSection(OFFICE, APPLICANT_ID, "address", { ...ADDRESS_FORM, street: "Geheimstraße 1" }, "v");

    expect(result).toMatchObject({ success: false, kind: "error" });
    expect(JSON.stringify(spy.mock.calls)).not.toContain("Geheimstraße");
    expect(JSON.stringify(spy.mock.calls)).toContain("XX000");
  });
});

describe("sensitive values in failures", () => {
  const SECRET_IBAN = "DE89370400440532013000";
  const SECRET_TAX = "86095742719";
  const SECRET_SSN = "15070649C103";

  test("a database error whose message / details / hint contain the full values is neither returned nor logged", async () => {
    rpcMock.mockImplementation(async (name: string) => {
      if (name === "staff_get_applicant_section") {
        return {
          data: [{ can_edit: true, block_reason: null, version: "v", values: { account_holder: "Max", iban: SECRET_IBAN } }],
          error: null,
        };
      }
      return {
        data: null,
        error: {
          code: "23514",
          message: `new row violates check constraint; Failing row contains (${SECRET_IBAN}, ${SECRET_TAX}, ${SECRET_SSN})`,
          details: `Failing row contains (${SECRET_IBAN}, ${SECRET_TAX}, ${SECRET_SSN})`,
          hint: SECRET_TAX,
        },
      };
    });
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await saveStaffSection(OFFICE, APPLICANT_ID, "bank", { accountHolder: "Max", iban: SECRET_IBAN }, "v");

    expect(result).toEqual({ success: false, kind: "error", message: expect.any(String) });
    const everything = JSON.stringify([result, spy.mock.calls]);
    for (const secret of [SECRET_IBAN, SECRET_TAX, SECRET_SSN]) expect(everything).not.toContain(secret);
  });

  test("a validation failure for a sensitive field returns the field, never the value", async () => {
    rpcMock.mockResolvedValue({
      data: [{ can_edit: true, block_reason: null, version: "v", values: { tax_id: null } }],
      error: null,
    });

    const result = await saveStaffSection(OFFICE, APPLICANT_ID, "tax", { taxId: "12345678901" }, "v");

    expect(result).toMatchObject({ success: false, kind: "validation" });
    expect(JSON.stringify(result)).not.toContain("12345678901");
  });
});

describe("loadStaffSection", () => {
  test("returns the stored values as form strings plus the version", async () => {
    mockSectionThenUpdate(null);

    const result = await loadStaffSection(OFFICE, APPLICANT_ID, "address");

    expect(result).toMatchObject({
      status: "ok",
      version: "2026-10-07T12:00:00.123456+00:00",
      values: { street: "Musterstraße", addressAddition: "", postalCode: "10115" },
    });
  });

  test("a locked applicant yields the explanation and no values", async () => {
    rpcMock.mockResolvedValue({
      data: [{ can_edit: false, block_reason: "exported_locked", version: "v", values: null }],
      error: null,
    });

    expect(await loadStaffSection(OFFICE, APPLICANT_ID, "address")).toEqual({
      status: "blocked",
      message: "Bearbeitung nicht mehr möglich – bereits an Zvoove übertragen.",
    });
  });

  test("a database error is a generic error", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { code: "P0002" } });

    expect(await loadStaffSection(OFFICE, APPLICANT_ID, "address")).toMatchObject({ status: "error" });
  });
});

describe("getStaffEditState", () => {
  test("maps the database answer and explains a block", async () => {
    rpcMock.mockResolvedValue({
      data: [{ can_edit: false, block_reason: "export_in_progress", lohn_changed_after_completion: false }],
      error: null,
    });

    expect(await getStaffEditState(OFFICE, APPLICANT_ID)).toEqual({
      canEdit: false,
      blockReason: "export_in_progress",
      blockMessage: "Bearbeitung derzeit nicht möglich – Übertragung zu Zvoove läuft.",
      lohnChangedAfterCompletion: false,
    });
  });

  test("carries the Lohn 'Nach Erledigt geändert' fact", async () => {
    rpcMock.mockResolvedValue({
      data: [{ can_edit: true, block_reason: null, lohn_changed_after_completion: true }],
      error: null,
    });

    expect(await getStaffEditState(LOHN, APPLICANT_ID)).toMatchObject({ canEdit: true, lohnChangedAfterCompletion: true });
  });

  test("not found / not authorized is null, any other failure throws", async () => {
    rpcMock.mockResolvedValueOnce({ data: null, error: { code: "P0002" } });
    expect(await getStaffEditState(LOHN, APPLICANT_ID)).toBeNull();
    rpcMock.mockResolvedValueOnce({ data: null, error: { code: "42501" } });
    expect(await getStaffEditState(LOHN, APPLICANT_ID)).toBeNull();
    rpcMock.mockResolvedValueOnce({ data: null, error: { code: "XX000" } });
    await expect(getStaffEditState(LOHN, APPLICANT_ID)).rejects.toThrow();
  });

  test("an invalid applicant id is null without a call", async () => {
    expect(await getStaffEditState(OFFICE, "nope")).toBeNull();
    expect(rpcMock).not.toHaveBeenCalled();
  });
});

describe("listStaffChanges", () => {
  test("formats the stored events for display", async () => {
    rpcMock.mockResolvedValue({
      data: [
        {
          event_id: "e1",
          created_at: "2026-10-07T12:30:00+00:00",
          actor_name: "Olga Office",
          actor_role: "office",
          fields: [{ field_key: "street", previous_value: "A", new_value: "B", redaction: "none" }],
        },
      ],
      error: null,
    });

    const events = await listStaffChanges(OFFICE, APPLICANT_ID);

    expect(events).toHaveLength(1);
    expect(events[0].fields[0]).toMatchObject({ label: "Straße", previous: "A", next: "B" });
  });

  test("a failure throws (the action turns it into a generic error)", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { code: "XX000" } });
    await expect(listStaffChanges(OFFICE, APPLICANT_ID)).rejects.toThrow();
  });
});

describe("staffBlockMessage", () => {
  test("null stays null; every known reason has a German explanation", () => {
    expect(staffBlockMessage(null)).toBeNull();
    for (const reason of [
      "exported_locked", "export_in_progress", "export_claim_stale", "handover_anomaly",
      "not_submitted", "suppressed", "not_exported",
    ]) {
      expect(staffBlockMessage(reason)).toMatch(/^Bearbeitung/);
    }
  });
});
