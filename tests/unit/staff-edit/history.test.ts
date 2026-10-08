import { describe, expect, test } from "vitest";
import { formatHistoryEvent, type RawHistoryEvent } from "@/lib/staff-edit/history";

function event(fields: RawHistoryEvent["fields"], role: "office" | "lohn" = "office"): RawHistoryEvent {
  return {
    event_id: "e1",
    created_at: "2026-10-07T12:30:00.123456+00:00",
    actor_name: "Max Mustermann",
    actor_role: role,
    fields,
  };
}

describe("formatHistoryEvent", () => {
  test("uses German labels and shows previous -> next for plain values", () => {
    const formatted = formatHistoryEvent(
      event([
        { field_key: "street", previous_value: "Alte Straße 10", new_value: "Neue Straße 20", redaction: "none" },
        { field_key: "postal_code", previous_value: "67547", new_value: "67549", redaction: "none" },
      ]),
    );
    expect(formatted.actorName).toBe("Max Mustermann");
    expect(formatted.actorRoleLabel).toBe("Office");
    expect(formatted.fields).toEqual([
      { label: "Straße", previous: "Alte Straße 10", next: "Neue Straße 20", changedOnly: false },
      { label: "Postleitzahl", previous: "67547", next: "67549", changedOnly: false },
    ]);
  });

  test("no technical column name reaches the display", () => {
    const formatted = formatHistoryEvent(
      event([{ field_key: "had_temp_agency_employment_18m", previous_value: false, new_value: true, redaction: "none" }]),
    );
    expect(JSON.stringify(formatted)).not.toContain("had_temp_agency");
    expect(formatted.fields[0]).toMatchObject({ previous: "Nein", next: "Ja" });
  });

  test("null reads 'Nicht angegeben' on either side", () => {
    const formatted = formatHistoryEvent(
      event([{ field_key: "address_addition", previous_value: null, new_value: "Hinterhaus", redaction: "none" }]),
    );
    expect(formatted.fields[0]).toMatchObject({ previous: "Nicht angegeben", next: "Hinterhaus" });
  });

  test("enum and date values are shown with their labels", () => {
    const formatted = formatHistoryEvent(
      event([
        { field_key: "current_status", previous_value: "employed", new_value: "working_student", redaction: "none" },
        { field_key: "date_of_birth", previous_value: "1990-05-15", new_value: "1990-05-16", redaction: "none" },
        { field_key: "insurance_type", previous_value: "gesetzlich", new_value: "privat", redaction: "none" },
        { field_key: "short_term_employment_days", previous_value: 1, new_value: 30, redaction: "none" },
      ]),
    );
    expect(formatted.fields[0]).toMatchObject({ previous: "Hauptbeschäftigung", next: "Werkstudent" });
    expect(formatted.fields[1]).toMatchObject({ previous: "15.05.1990", next: "16.05.1990" });
    expect(formatted.fields[2].next).toMatch(/Privat/);
    expect(formatted.fields[3]).toMatchObject({ previous: "1 Tag", next: "30 Tage" });
  });

  test("masked IBAN / Steuer-ID values are shown exactly as stored (masked)", () => {
    const formatted = formatHistoryEvent(
      event(
        [
          { field_key: "iban", previous_value: "•••• 2051", new_value: "•••• 9013", redaction: "masked_last4" },
          { field_key: "tax_id", previous_value: "•••• 4821", new_value: "•••• 0937", redaction: "masked_last4" },
        ],
        "lohn",
      ),
    );
    expect(formatted.actorRoleLabel).toBe("Lohn");
    expect(formatted.fields[0]).toEqual({ label: "IBAN", previous: "•••• 2051", next: "•••• 9013", changedOnly: false });
    expect(formatted.fields[1]).toEqual({ label: "Steuer-ID", previous: "•••• 4821", next: "•••• 0937", changedOnly: false });
  });

  test("the Sozialversicherungsnummer only reads as changed, with no value at all", () => {
    const formatted = formatHistoryEvent(
      event([{ field_key: "social_security_number", previous_value: null, new_value: null, redaction: "changed_only" }]),
    );
    expect(formatted.fields[0]).toEqual({
      label: "Sozialversicherungsnummer",
      previous: null,
      next: null,
      changedOnly: true,
    });
  });
});
