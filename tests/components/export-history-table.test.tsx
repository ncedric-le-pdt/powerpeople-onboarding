// @vitest-environment jsdom
import { beforeEach, describe, expect, test, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ExportHistoryTable } from "@/components/office/export-history-table";
import type {
  OfficeZipExportActivityItem,
  OfficeZvooveExportActivityItem,
} from "@/lib/office/export-history-service";
import type { ZvooveExportAttemptEntry } from "@/lib/office/zvoove-export-history-service";

const { getZvooveExportAttemptDetailsActionMock } = vi.hoisted(() => ({
  getZvooveExportAttemptDetailsActionMock: vi.fn(),
}));

vi.mock("@/app/office/(dashboard)/export-history/actions", () => ({
  getZvooveExportAttemptDetailsAction: getZvooveExportAttemptDetailsActionMock,
}));

const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

const ZIP_ITEM: OfficeZipExportActivityItem = {
  kind: "zip",
  entryId: "eeeeeeee-1111-1111-1111-111111111111",
  applicantId: "11111111-1111-1111-1111-111111111111",
  firstName: "Anna",
  lastName: "Muster",
  occurredAt: "2026-08-16T10:00:00Z",
  actorName: "Sabine Büro",
  generatedFilename: "PowerPeople_Export_2026-08-16_1430.zip",
  exportVersion: 2,
};

const ZVOOVE_ITEM: OfficeZvooveExportActivityItem = {
  kind: "zvoove",
  entryId: "aaaaaaaa-1111-1111-1111-111111111111",
  applicantId: "22222222-2222-2222-2222-222222222222",
  firstName: "Bernd",
  lastName: "Zwei",
  occurredAt: "2026-09-28T08:00:00Z",
  actorName: "Sabine Büro",
  status: "partial_success",
  errorCode: null,
  scope: "full",
  personalnummer: "100007164",
  attemptedFields: ["birthDate", "gender"],
  documents: { total: 3, succeeded: 1, failed: 0, reconciliationRequired: 2 },
};

const ATTEMPT_DETAILS: ZvooveExportAttemptEntry = {
  attemptId: ZVOOVE_ITEM.entryId,
  createdAt: ZVOOVE_ITEM.occurredAt,
  resolvedAt: "2026-09-28T08:00:05Z",
  status: "partial_success",
  scope: "full",
  personalnummer: "100007164",
  errorCode: null,
  attemptedFields: ["birthDate", "gender"],
  actorName: "Sabine Büro",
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
};

beforeEach(() => {
  getZvooveExportAttemptDetailsActionMock.mockReset();
});

describe("ExportHistoryTable — ZIP rows", () => {
  test("renders an empty table (header only) when items is empty", () => {
    render(<ExportHistoryTable items={[]} />);

    expect(screen.getByRole("table")).toBeInTheDocument();
    expect(screen.queryAllByRole("row")).toHaveLength(1); // header row only
  });

  test("renders type, date, result, filename, version and office user name", () => {
    render(<ExportHistoryTable items={[ZIP_ITEM]} />);

    const row = screen.getByRole("row", { name: /Anna Muster/ });
    expect(within(row).getByText("ZIP-Export")).toBeInTheDocument();
    expect(within(row).getByText("Erstellt")).toBeInTheDocument();
    expect(within(row).getByText("PowerPeople_Export_2026-08-16_1430.zip · Version 2")).toBeInTheDocument();
    expect(within(row).getByText("Sabine Büro")).toBeInTheDocument();
    expect(within(row).getByText("16.08.2026, 12:00")).toBeInTheDocument();
    expect(within(row).queryByRole("button")).not.toBeInTheDocument();
  });

  test("the applicant name links to that applicant's detail page", () => {
    render(<ExportHistoryTable items={[ZIP_ITEM]} />);

    const link = screen.getByRole("link", { name: "Anna Muster" });
    expect(link).toHaveAttribute("href", "/office/applicants/11111111-1111-1111-1111-111111111111?from=export-history");
  });

  test("a null actorName falls back to a human-readable placeholder, never a raw id", () => {
    render(<ExportHistoryTable items={[{ ...ZIP_ITEM, actorName: null }]} />);

    const row = screen.getByRole("row", { name: /Anna Muster/ });
    expect(within(row).getByText("Unbekannt")).toBeInTheDocument();
    expect(row.textContent).not.toMatch(UUID_PATTERN);
  });

  test("two rows from the same batch (shared filename) both render independently", () => {
    const second: OfficeZipExportActivityItem = {
      ...ZIP_ITEM,
      entryId: "eeeeeeee-2222-2222-2222-222222222222",
      applicantId: "33333333-3333-3333-3333-333333333333",
      firstName: "Clara",
      lastName: "Drei",
    };
    render(<ExportHistoryTable items={[ZIP_ITEM, second]} />);

    expect(screen.getAllByText("PowerPeople_Export_2026-08-16_1430.zip · Version 2")).toHaveLength(2);
    expect(screen.getByRole("link", { name: "Anna Muster" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Clara Drei" })).toBeInTheDocument();
  });
});

describe("ExportHistoryTable — zvoove rows", () => {
  test("renders type, German status, actor and a compact summary without ids", () => {
    render(<ExportHistoryTable items={[ZVOOVE_ITEM]} />);

    const row = screen.getByRole("row", { name: /Bernd Zwei/ });
    expect(within(row).getByText("zvoove · Bewerber")).toBeInTheDocument();
    expect(within(row).getByText("Teilweise erfolgreich")).toBeInTheDocument();
    expect(within(row).getByText("Sabine Büro")).toBeInTheDocument();
    expect(row).toHaveTextContent("Personalnr. 100007164 · 2 Felder · 1/3 Dokumente erfolgreich, 2 Abstimmung erforderlich");
    expect(row.textContent).not.toMatch(UUID_PATTERN);
  });

  test("a documents-only attempt is labelled as a later document transfer, distinct from the applicant transfer", () => {
    render(<ExportHistoryTable items={[{ ...ZVOOVE_ITEM, scope: "documents_only" }]} />);

    const row = screen.getByRole("row", { name: /Bernd Zwei/ });
    expect(within(row).getByText("zvoove · Dokumente")).toBeInTheDocument();
    expect(within(row).queryByText("zvoove · Bewerber")).not.toBeInTheDocument();
  });

  test.each([
    ["pending", "Ausstehend"],
    ["success", "Erfolgreich"],
    ["already_current", "Bereits aktuell"],
    ["verification_failed", "Prüfung fehlgeschlagen"],
    ["failed", "Fehlgeschlagen"],
  ] as const)("status %s is shown as %s", (status, label) => {
    render(<ExportHistoryTable items={[{ ...ZVOOVE_ITEM, status }]} />);
    expect(screen.getByText(label)).toBeInTheDocument();
  });

  test("an attempt without document rows says so instead of a zero ratio", () => {
    render(<ExportHistoryTable items={[{ ...ZVOOVE_ITEM, attemptedFields: ["gender"], documents: { total: 0, succeeded: 0, failed: 0, reconciliationRequired: 0 } }]} />);
    expect(screen.getByRole("row", { name: /Bernd Zwei/ })).toHaveTextContent("1 Feld · keine Dokumente");
  });

  test("details are collapsed initially and loaded on demand when expanded", async () => {
    const user = userEvent.setup();
    getZvooveExportAttemptDetailsActionMock.mockResolvedValue({ success: true, attempt: ATTEMPT_DETAILS });

    render(<ExportHistoryTable items={[ZVOOVE_ITEM]} />);
    const toggle = screen.getByRole("button", { name: "Details anzeigen" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(getZvooveExportAttemptDetailsActionMock).not.toHaveBeenCalled();

    await user.click(toggle);

    expect(getZvooveExportAttemptDetailsActionMock).toHaveBeenCalledWith(ZVOOVE_ITEM.entryId);
    expect(await screen.findByText("Übertragene Felder: Geburtsdatum, Geschlecht")).toBeInTheDocument();
    expect(screen.getByText("Ausgelöst von: Sabine Büro")).toBeInTheDocument();
    const documentItem = screen.getByText("Infektionsschutzbelehrung").closest("li");
    expect(documentItem).toHaveTextContent("Abstimmung erforderlich");
    expect(documentItem).toHaveTextContent("HTTP-Status: 400");
    expect(documentItem).toHaveTextContent("Fehlercode: unexpected_status");
    expect(documentItem).toHaveTextContent("zvoove hat die Anfrage mit einem unerwarteten Status beantwortet.");
    expect(screen.getByRole("button", { name: "Details ausblenden" })).toHaveAttribute("aria-expanded", "true");
  });

  test("collapsing and re-expanding does not reload the details", async () => {
    const user = userEvent.setup();
    getZvooveExportAttemptDetailsActionMock.mockResolvedValue({ success: true, attempt: ATTEMPT_DETAILS });

    render(<ExportHistoryTable items={[ZVOOVE_ITEM]} />);
    await user.click(screen.getByRole("button", { name: "Details anzeigen" }));
    await screen.findByText("Übertragene Felder: Geburtsdatum, Geschlecht");
    await user.click(screen.getByRole("button", { name: "Details ausblenden" }));
    expect(screen.queryByText("Übertragene Felder: Geburtsdatum, Geschlecht")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Details anzeigen" }));

    expect(await screen.findByText("Übertragene Felder: Geburtsdatum, Geschlecht")).toBeInTheDocument();
    expect(getZvooveExportAttemptDetailsActionMock).toHaveBeenCalledTimes(1);
  });

  test("a details load failure shows an inline error for that row only", async () => {
    const user = userEvent.setup();
    getZvooveExportAttemptDetailsActionMock.mockResolvedValue({
      success: false,
      error: "Die Details dieser zvoove-Übertragung konnten nicht geladen werden.",
    });

    render(<ExportHistoryTable items={[ZIP_ITEM, ZVOOVE_ITEM]} />);
    await user.click(screen.getByRole("button", { name: "Details anzeigen" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Die Details dieser zvoove-Übertragung konnten nicht geladen werden.");
    expect(screen.getByRole("link", { name: "Anna Muster" })).toBeInTheDocument();
  });
});
