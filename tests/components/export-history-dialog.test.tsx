// @vitest-environment jsdom
import { describe, expect, test, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ExportHistoryDialog } from "@/components/office/export-history-dialog";
import type { OfficeExportHistoryEntry } from "@/lib/office/export-history-service";

const { getExportHistoryActionMock } = vi.hoisted(() => ({ getExportHistoryActionMock: vi.fn() }));

vi.mock("@/app/office/(dashboard)/applicants/[applicantId]/actions", () => ({
  getExportHistoryAction: getExportHistoryActionMock,
}));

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
});
