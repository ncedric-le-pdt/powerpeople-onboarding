// @vitest-environment jsdom
import { describe, expect, test } from "vitest";
import { render, screen } from "@testing-library/react";
import { ZvooveAttemptDetails } from "@/components/office/zvoove-attempt-details";
import type { ZvooveExportAttemptEntry } from "@/lib/office/zvoove-export-history-service";

const BASE: ZvooveExportAttemptEntry = {
  attemptId: "aaaaaaaa-1111-1111-1111-111111111111",
  createdAt: "2026-09-28T08:00:00Z",
  resolvedAt: "2026-09-28T08:00:05Z",
  status: "success",
  scope: "full",
  personalnummer: "100007164",
  errorCode: null,
  attemptedFields: ["birthDate", "birthCountryCode", "citizenshipCountryCode", "gender", "maritalStatus", "address.streetAddress"],
  actorName: "Sabine Büro",
  documents: [],
};

const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

describe("ZvooveAttemptDetails", () => {
  test("a successful attempt lists its transferred fields with German labels, the actor and completion time", () => {
    const { container } = render(<ZvooveAttemptDetails attempt={BASE} />);

    expect(screen.getByText("Personalnummer: 100007164")).toBeInTheDocument();
    expect(screen.getByText("Ausgelöst von: Sabine Büro")).toBeInTheDocument();
    expect(screen.getByText("Abgeschlossen: 28.09.2026, 10:00")).toBeInTheDocument();
    expect(
      screen.getByText(
        "Übertragene Felder: Geburtsdatum, Geburtsland, Staatsangehörigkeit, Geschlecht, Familienstand, Straße und Hausnummer",
      ),
    ).toBeInTheDocument();
    expect(container.textContent).not.toMatch(UUID_PATTERN);
  });

  test("an unknown actor is shown as Unbekannt, never as an id", () => {
    render(<ZvooveAttemptDetails attempt={{ ...BASE, actorName: null }} />);
    expect(screen.getByText("Ausgelöst von: Unbekannt")).toBeInTheDocument();
  });

  test("a failed attempt shows the German explanation and keeps the raw code as secondary text", () => {
    render(<ZvooveAttemptDetails attempt={{ ...BASE, status: "failed", errorCode: "zvoove_write_failed", attemptedFields: ["gender"] }} />);

    expect(
      screen.getByText("Das Schreiben nach zvoove ist fehlgeschlagen. Ob zvoove die Daten übernommen hat, ist unklar."),
    ).toBeInTheDocument();
    expect(screen.getByText("Fehlercode: zvoove_write_failed")).toBeInTheDocument();
    // Not claimed as transferred on a non-successful outcome.
    expect(screen.getByText("Versuchte Felder: Geschlecht")).toBeInTheDocument();
    expect(screen.queryByText(/Übertragene Felder/)).not.toBeInTheDocument();
  });

  test("an unrecognised stored error code still shows a readable fallback plus the raw code", () => {
    render(<ZvooveAttemptDetails attempt={{ ...BASE, status: "failed", errorCode: "something_new", attemptedFields: [] }} />);
    expect(screen.getByText("Unbekannter Fehler.")).toBeInTheDocument();
    expect(screen.getByText("Fehlercode: something_new")).toBeInTheDocument();
  });

  test("already_current says nothing needed changing, without any failure wording", () => {
    render(<ZvooveAttemptDetails attempt={{ ...BASE, status: "already_current", attemptedFields: [] }} />);
    expect(screen.getByText("Keine Felder geändert – die Daten in zvoove waren bereits aktuell.")).toBeInTheDocument();
    expect(screen.queryByText(/fehlgeschlagen|Fehlercode/i)).not.toBeInTheDocument();
  });

  test("a pending attempt without a completion time is marked as not yet completed", () => {
    render(<ZvooveAttemptDetails attempt={{ ...BASE, status: "pending", resolvedAt: null, attemptedFields: [] }} />);
    expect(screen.getByText("Diese Übertragung wurde (noch) nicht abgeschlossen.")).toBeInTheDocument();
    expect(screen.queryByText(/Abgeschlossen:/)).not.toBeInTheDocument();
  });

  test("document rows show label, route, status, HTTP status, raw code and a German explanation", () => {
    render(
      <ZvooveAttemptDetails
        attempt={{
          ...BASE,
          status: "partial_success",
          documents: [
            {
              documentExportId: "dddddddd-1111-1111-1111-111111111111",
              documentTypeLabel: "Infektionsschutzbelehrung",
              route: "GB",
              status: "reconciliation_required",
              errorCode: "unexpected_status",
              errorHttpStatus: 400,
              createdAt: "2026-09-28T08:00:03Z",
            },
          ],
        }}
      />,
    );

    const item = screen.getByText("Infektionsschutzbelehrung").closest("li");
    expect(item).toHaveTextContent("GB · Abstimmung erforderlich · HTTP-Status: 400 · Fehlercode: unexpected_status");
    expect(item).toHaveTextContent("zvoove hat die Anfrage mit einem unerwarteten Status beantwortet.");
  });

  test("the Einreichungsnachweis is listed individually with route, status, error and time", () => {
    render(
      <ZvooveAttemptDetails
        attempt={{
          ...BASE,
          status: "partial_success",
          documents: [
            {
              documentExportId: "dddddddd-2222-2222-2222-222222222222",
              documentTypeLabel: "Einreichungsnachweis",
              route: "PE",
              status: "reconciliation_required",
              errorCode: "server_error",
              errorHttpStatus: 500,
              createdAt: "2026-09-28T08:00:03Z",
              resolvedAt: "2026-09-28T08:00:05Z",
            },
          ],
        }}
      />,
    );
    const item = screen.getByText("Einreichungsnachweis").closest("li");
    expect(item).toHaveTextContent("PE · Abstimmung erforderlich · HTTP-Status: 500 · Fehlercode: server_error · 28.09.2026");
  });

  test("partial_success without its own document rows explains that open documents come from an earlier attempt", () => {
    render(<ZvooveAttemptDetails attempt={{ ...BASE, status: "partial_success", documents: [] }} />);
    expect(screen.getByText(/Offene Dokumente stammen aus einer früheren Übertragung/)).toBeInTheDocument();
  });
});
