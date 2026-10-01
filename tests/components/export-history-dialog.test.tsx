// @vitest-environment jsdom
import { beforeEach, describe, expect, test, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ExportHistoryDialog } from "@/components/office/export-history-dialog";
import type { OfficeExportHistoryEntry } from "@/lib/office/export-history-service";
import type { ZvooveExportAttemptEntry } from "@/lib/office/zvoove-export-history-service";

const { getExportHistoryActionMock, getZvooveExportHistoryActionMock } = vi.hoisted(() => ({
  getExportHistoryActionMock: vi.fn(),
  getZvooveExportHistoryActionMock: vi.fn(),
}));

vi.mock("@/app/office/(dashboard)/applicants/[applicantId]/actions", () => ({
  getExportHistoryAction: getExportHistoryActionMock,
  getZvooveExportHistoryAction: getZvooveExportHistoryActionMock,
}));

// Every existing (pre-Zvoove-history) test only cares about the PDF
// "Dokumentenexport" section — default the new Zvoove call to an empty,
// successful result so none of them need to know about it. Tests that
// specifically exercise Zvoove history override this per-test.
beforeEach(() => {
  getZvooveExportHistoryActionMock.mockReset();
  getZvooveExportHistoryActionMock.mockResolvedValue({ success: true, entries: [] });
});

// jsdom's lack of <dialog>'s showModal()/close() is already polyfilled
// globally in tests/setup/vitest.setup.ts.

const APPLICANT_ID = "77777777-7777-7777-7777-777777777777";

const ENTRIES: OfficeExportHistoryEntry[] = [
  {
    exportId: "eeeeeeee-2222-2222-2222-222222222222",
    generatedAt: "2026-08-16T10:00:00Z",
    generatedFilename: "Anna_Muster_2026-08-16_Export.zip",
    exportVersion: 2,
    generatedByName: "Sabine Büro",
  },
  {
    exportId: "eeeeeeee-1111-1111-1111-111111111111",
    generatedAt: "2026-08-15T10:00:00Z",
    generatedFilename: "Anna_Muster_2026-08-15_Export.zip",
    exportVersion: 1,
    generatedByName: null,
  },
];

describe("ExportHistoryDialog", () => {
  test("renders the Exportverlauf trigger button", () => {
    render(<ExportHistoryDialog applicantId={APPLICANT_ID} />);
    expect(screen.getByRole("button", { name: "Exportverlauf" })).toBeInTheDocument();
  });

  test("clicking the trigger shows a loading state, then calls the action with the applicantId", async () => {
    const user = userEvent.setup();
    let resolveAction!: (value: { success: true; entries: OfficeExportHistoryEntry[] }) => void;
    getExportHistoryActionMock.mockReturnValue(
      new Promise((resolve) => {
        resolveAction = resolve;
      }),
    );

    render(<ExportHistoryDialog applicantId={APPLICANT_ID} />);
    await user.click(screen.getByRole("button", { name: "Exportverlauf" }));

    expect(screen.getByRole("status")).toHaveTextContent("wird geladen");
    expect(getExportHistoryActionMock).toHaveBeenCalledWith(APPLICANT_ID);

    resolveAction({ success: true, entries: [] });
  });

  test("shows a clear empty state when there is no history yet", async () => {
    const user = userEvent.setup();
    getExportHistoryActionMock.mockResolvedValue({ success: true, entries: [] });

    render(<ExportHistoryDialog applicantId={APPLICANT_ID} />);
    await user.click(screen.getByRole("button", { name: "Exportverlauf" }));

    expect(await screen.findByText("Für diesen Bewerber wurde noch kein Export erstellt.")).toBeInTheDocument();
  });

  test("renders history entries newest first, with filename, version, and office user name", async () => {
    const user = userEvent.setup();
    getExportHistoryActionMock.mockResolvedValue({ success: true, entries: ENTRIES });

    render(<ExportHistoryDialog applicantId={APPLICANT_ID} />);
    await user.click(screen.getByRole("button", { name: "Exportverlauf" }));

    const items = await screen.findAllByRole("listitem");
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent("Anna_Muster_2026-08-16_Export.zip");
    expect(items[0]).toHaveTextContent("Version 2");
    expect(items[0]).toHaveTextContent("Sabine Büro");
    expect(items[1]).toHaveTextContent("Anna_Muster_2026-08-15_Export.zip");
    expect(items[1]).toHaveTextContent("Version 1");
  });

  test("a null generatedByName falls back to a human-readable placeholder, never a raw id", async () => {
    const user = userEvent.setup();
    getExportHistoryActionMock.mockResolvedValue({ success: true, entries: [ENTRIES[1]] });

    render(<ExportHistoryDialog applicantId={APPLICANT_ID} />);
    await user.click(screen.getByRole("button", { name: "Exportverlauf" }));

    const item = await screen.findByRole("listitem");
    expect(item).toHaveTextContent("Unbekannt");
    expect(item).not.toHaveTextContent(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/);
  });

  test("an error result shows a safe error message, not raw backend detail", async () => {
    const user = userEvent.setup();
    getExportHistoryActionMock.mockResolvedValue({
      success: false,
      error: "Der Exportverlauf konnte nicht geladen werden. Bitte versuchen Sie es erneut.",
    });

    render(<ExportHistoryDialog applicantId={APPLICANT_ID} />);
    await user.click(screen.getByRole("button", { name: "Exportverlauf" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("konnte nicht geladen werden");
  });

  test("the dialog is a real <dialog> element and closes via its Schließen button", async () => {
    const user = userEvent.setup();
    getExportHistoryActionMock.mockResolvedValue({ success: true, entries: [] });

    render(<ExportHistoryDialog applicantId={APPLICANT_ID} />);
    await user.click(screen.getByRole("button", { name: "Exportverlauf" }));
    await screen.findByText("Für diesen Bewerber wurde noch kein Export erstellt.");

    const dialog = document.querySelector("dialog");
    expect(dialog).toHaveAttribute("open");

    await user.click(screen.getByRole("button", { name: "Schließen" }));
    expect(dialog).not.toHaveAttribute("open");
  });

  describe("Zvoove export history", () => {
    beforeEach(() => {
      getExportHistoryActionMock.mockResolvedValue({ success: true, entries: [] });
    });

    test("shows a clear empty state when no Zvoove attempt has ever been made", async () => {
      const user = userEvent.setup();
      getZvooveExportHistoryActionMock.mockResolvedValue({ success: true, entries: [] });

      render(<ExportHistoryDialog applicantId={APPLICANT_ID} />);
      await user.click(screen.getByRole("button", { name: "Exportverlauf" }));

      expect(await screen.findByText("Für diesen Bewerber wurde noch keine zvoove-Übertragung versucht.")).toBeInTheDocument();
    });

    test("renders a successful attempt with its document route and status, never a raw JSON dump", async () => {
      const user = userEvent.setup();
      const attempts: ZvooveExportAttemptEntry[] = [
        {
          attemptId: "aaaaaaaa-1111-1111-1111-111111111111",
          createdAt: "2026-09-22T07:26:47Z",
          status: "success",
          scope: "full",
          personalnummer: "100007136",
          errorCode: null,
          resolvedAt: null,
          attemptedFields: [],
          actorName: null,
          documents: [
            {
              documentExportId: "dddddddd-1111-1111-1111-111111111111",
              documentTypeLabel: "Infektionsschutzbelehrung",
              route: "GB",
              status: "success",
              errorCode: null,
              errorHttpStatus: null,
              createdAt: "2026-09-22T07:26:31Z",
            },
          ],
        },
      ];
      getZvooveExportHistoryActionMock.mockResolvedValue({ success: true, entries: attempts });

      render(<ExportHistoryDialog applicantId={APPLICANT_ID} />);
      await user.click(screen.getByRole("button", { name: "Exportverlauf" }));

      expect(await screen.findByText("Erfolgreich")).toBeInTheDocument();
      expect(screen.getByText("Personalnummer: 100007136")).toBeInTheDocument();
      expect(screen.getByText(/Infektionsschutzbelehrung/)).toBeInTheDocument();
      expect(screen.getByText(/GB/)).toBeInTheDocument();
      expect(screen.queryByText(/^\{/)).not.toBeInTheDocument();
    });

    test("a failed attempt shows its error code, and a failed document export shows its HTTP status and error code", async () => {
      const user = userEvent.setup();
      const attempts: ZvooveExportAttemptEntry[] = [
        {
          attemptId: "aaaaaaaa-2222-2222-2222-222222222222",
          createdAt: "2026-09-22T10:57:05Z",
          status: "failed",
          scope: "full",
          personalnummer: "100007136",
          errorCode: "unexpected_status",
          resolvedAt: null,
          attemptedFields: [],
          actorName: null,
          documents: [
            {
              documentExportId: "dddddddd-2222-2222-2222-222222222222",
              documentTypeLabel: "Ausweisdokument",
              route: "PA",
              status: "reconciliation_required",
              errorCode: "unexpected_status",
              errorHttpStatus: 400,
              createdAt: "2026-09-22T10:57:05Z",
            },
          ],
        },
      ];
      getZvooveExportHistoryActionMock.mockResolvedValue({ success: true, entries: attempts });

      render(<ExportHistoryDialog applicantId={APPLICANT_ID} />);
      await user.click(screen.getByRole("button", { name: "Exportverlauf" }));

      expect(await screen.findByText("Fehlgeschlagen")).toBeInTheDocument();
      expect(screen.getByText("Fehlercode: unexpected_status")).toBeInTheDocument();
      const documentItem = screen.getByText("Ausweisdokument").closest("li");
      expect(documentItem).toHaveTextContent("Abstimmung erforderlich");
      expect(documentItem).toHaveTextContent("HTTP-Status: 400");
      expect(documentItem).toHaveTextContent("Fehlercode: unexpected_status");
    });

    test("'already_current' is presented as a normal outcome, never labeled or worded as a failure", async () => {
      const user = userEvent.setup();
      const attempts: ZvooveExportAttemptEntry[] = [
        {
          attemptId: "aaaaaaaa-3333-3333-3333-333333333333",
          createdAt: "2026-09-23T00:00:00Z",
          status: "already_current",
          scope: "full",
          personalnummer: "100007136",
          errorCode: null,
          resolvedAt: null,
          attemptedFields: [],
          actorName: null,
          documents: [
            {
              documentExportId: "dddddddd-3333-3333-3333-333333333333",
              documentTypeLabel: "Ausweisdokument",
              route: "AE",
              status: "success",
              errorCode: null,
              errorHttpStatus: null,
              createdAt: "2026-09-23T00:00:00Z",
            },
          ],
        },
      ];
      getZvooveExportHistoryActionMock.mockResolvedValue({ success: true, entries: attempts });

      render(<ExportHistoryDialog applicantId={APPLICANT_ID} />);
      await user.click(screen.getByRole("button", { name: "Exportverlauf" }));

      expect(await screen.findByText("Bereits aktuell")).toBeInTheDocument();
      expect(screen.queryByText(/Fehlgeschlagen/)).not.toBeInTheDocument();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(screen.getByText(/AE/)).toBeInTheDocument();
    });

    test("a Zvoove-history load failure shows an inline error only in that section, without hiding the Dokumentenexport section", async () => {
      const user = userEvent.setup();
      getExportHistoryActionMock.mockResolvedValue({ success: true, entries: ENTRIES });
      getZvooveExportHistoryActionMock.mockResolvedValue({
        success: false,
        error: "Der zvoove-Übertragungsverlauf konnte nicht geladen werden. Bitte versuchen Sie es erneut.",
      });

      render(<ExportHistoryDialog applicantId={APPLICANT_ID} />);
      await user.click(screen.getByRole("button", { name: "Exportverlauf" }));

      expect(await screen.findByText("Anna_Muster_2026-08-16_Export.zip")).toBeInTheDocument();
      expect(screen.getByRole("alert")).toHaveTextContent("zvoove-Übertragungsverlauf konnte nicht geladen werden");
    });
  });
});

describe("ExportHistoryDialog — shared zvoove attempt details (P0-B)", () => {
  test("shows the actor, the German field labels and the readable error explanation for each attempt", async () => {
    const user = userEvent.setup();
    getExportHistoryActionMock.mockResolvedValue({ success: true, entries: [] });
    getZvooveExportHistoryActionMock.mockResolvedValue({
      success: true,
      entries: [
        {
          attemptId: "aaaaaaaa-4444-4444-4444-444444444444",
          createdAt: "2026-09-28T08:00:00Z",
          resolvedAt: "2026-09-28T08:00:02Z",
          status: "failed",
          scope: "full",
          personalnummer: "100007164",
          errorCode: "invalid_country_mapping",
          attemptedFields: [],
          actorName: "Sabine Büro",
          documents: [],
        },
      ] satisfies ZvooveExportAttemptEntry[],
    });

    render(<ExportHistoryDialog applicantId={APPLICANT_ID} />);
    await user.click(screen.getByRole("button", { name: "Exportverlauf" }));

    expect(await screen.findByText("Ausgelöst von: Sabine Büro")).toBeInTheDocument();
    expect(screen.getByText(/Ein Land \(Adresse, Geburtsland oder Staatsangehörigkeit\) kann in zvoove nicht abgebildet werden/)).toBeInTheDocument();
    expect(screen.getByText("Fehlercode: invalid_country_mapping")).toBeInTheDocument();
  });
});
