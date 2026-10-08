// @vitest-environment jsdom
import { beforeEach, describe, expect, test, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { EditableSection, SectionEditAction } from "@/components/staff-edit/editable-section";
import { OfficeEditableSection } from "@/components/office/office-editable-section";
import { ApplicantExportStateProvider, useApplicantExportState } from "@/components/office/applicant-export-state";
import type { StaffEditActions } from "@/lib/staff-edit/action-types";
import { ZVOOVE_ALIGNMENT_REMINDER } from "@/lib/staff-edit/messages";

// A save is followed by a full reload that carries the confirmation across it
// (reload.ts); the reload itself is the one thing jsdom cannot do.
const { reloadMock } = vi.hoisted(() => ({ reloadMock: vi.fn() }));
vi.mock("@/components/staff-edit/reload", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/components/staff-edit/reload")>();
  return {
    ...original,
    reloadWithNotice: (applicantId: string, section: string, notice: { text: string; tone: string }) => {
      reloadMock(applicantId, section, notice);
    },
  };
});

const APPLICANT_ID = "77777777-7777-7777-7777-777777777777";

const ADDRESS_VALUES = {
  street: "Musterstraße",
  houseNumber: "12a",
  addressAddition: "",
  postalCode: "10115",
  city: "Berlin",
  country: "Deutschland",
  contactPhone: "+49 151 23456789",
};

function makeActions(overrides: Partial<StaffEditActions> = {}): StaffEditActions {
  return {
    loadSection: vi.fn().mockResolvedValue({
      status: "ok",
      values: ADDRESS_VALUES,
      version: "2026-10-07T12:00:00.123456+00:00",
      dateContext: { today: "2026-10-08", year: 2026 },
    }),
    saveSection: vi.fn().mockResolvedValue({ success: true, outcome: "saved", changedLabels: ["Straße"], zvooveReminder: false }),
    loadHistory: vi.fn(),
    ...overrides,
  };
}

function Read() {
  return (
    <section>
      <h2>Adresse</h2>
      <p>Musterstraße (gelesen)</p>
      <SectionEditAction />
    </section>
  );
}

beforeEach(() => {
  reloadMock.mockReset();
  window.sessionStorage.clear();
});

describe("EditableSection", () => {
  test("shows the read view with a Bearbeiten control; no form and no values are loaded until it is clicked", () => {
    const actions = makeActions();
    render(
      <EditableSection applicantId={APPLICANT_ID} section="address" actions={actions} canEdit>
        <Read />
      </EditableSection>,
    );

    expect(screen.getByRole("button", { name: "Bearbeiten" })).toBeInTheDocument();
    expect(screen.queryByRole("form")).not.toBeInTheDocument();
    expect(actions.loadSection).not.toHaveBeenCalled();
  });

  test("renders no Bearbeiten control when editing is not allowed", () => {
    render(
      <EditableSection applicantId={APPLICANT_ID} section="address" actions={makeActions()} canEdit={false}>
        <Read />
      </EditableSection>,
    );

    expect(screen.queryByRole("button", { name: "Bearbeiten" })).not.toBeInTheDocument();
  });

  test("Bearbeiten loads the section, replaces the read view with the form and Abbrechen restores it", async () => {
    const user = userEvent.setup();
    const actions = makeActions();
    render(
      <EditableSection applicantId={APPLICANT_ID} section="address" actions={actions} canEdit>
        <Read />
      </EditableSection>,
    );

    await user.click(screen.getByRole("button", { name: "Bearbeiten" }));

    expect(actions.loadSection).toHaveBeenCalledWith(APPLICANT_ID, "address");
    expect(await screen.findByRole("form", { name: "Adresse bearbeiten" })).toBeInTheDocument();
    expect(screen.getByLabelText(/Straße/)).toHaveValue("Musterstraße");
    expect(screen.queryByText("Musterstraße (gelesen)")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Abbrechen" }));

    expect(screen.queryByRole("form")).not.toBeInTheDocument();
    expect(screen.getByText("Musterstraße (gelesen)")).toBeInTheDocument();
    expect(actions.saveSection).not.toHaveBeenCalled();
  });

  test("Speichern sends the whole section with the loaded version, refreshes the page and confirms", async () => {
    const user = userEvent.setup();
    const actions = makeActions();
    render(
      <EditableSection applicantId={APPLICANT_ID} section="address" actions={actions} canEdit>
        <Read />
      </EditableSection>,
    );

    await user.click(screen.getByRole("button", { name: "Bearbeiten" }));
    const street = await screen.findByLabelText(/Straße/);
    await user.clear(street);
    await user.type(street, "Neue Straße");
    await user.click(screen.getByRole("button", { name: "Speichern" }));

    await waitFor(() => expect(actions.saveSection).toHaveBeenCalledTimes(1));
    expect(actions.saveSection).toHaveBeenCalledWith(
      APPLICANT_ID,
      "address",
      { ...ADDRESS_VALUES, street: "Neue Straße" },
      "2026-10-07T12:00:00.123456+00:00",
    );
    // The committed state is shown by a reload that carries the confirmation.
    await waitFor(() => expect(reloadMock).toHaveBeenCalledTimes(1));
    expect(reloadMock).toHaveBeenCalledWith(APPLICANT_ID, "address", { text: "Änderungen gespeichert.", tone: "success" });
    expect(screen.queryByRole("form")).not.toBeInTheDocument();
  });

  test("the confirmation left by the reload is shown once after the page came back", () => {
    window.sessionStorage.setItem(
      `pp-staff-edit-notice:${APPLICANT_ID}:address`,
      JSON.stringify({ text: "Änderungen gespeichert.", tone: "success" }),
    );
    const { unmount } = render(
      <EditableSection applicantId={APPLICANT_ID} section="address" actions={makeActions()} canEdit>
        <Read />
      </EditableSection>,
    );

    expect(screen.getByRole("status")).toHaveTextContent("Änderungen gespeichert.");
    unmount();
    render(
      <EditableSection applicantId={APPLICANT_ID} section="address" actions={makeActions()} canEdit>
        <Read />
      </EditableSection>,
    );
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  test("a Lohn correction of a Zvoove-relevant field shows the manual alignment reminder", async () => {
    const user = userEvent.setup();
    const actions = makeActions({
      saveSection: vi.fn().mockResolvedValue({ success: true, outcome: "saved", changedLabels: ["Straße"], zvooveReminder: true }),
    });
    render(
      <EditableSection applicantId={APPLICANT_ID} section="address" actions={actions} canEdit>
        <Read />
      </EditableSection>,
    );

    await user.click(screen.getByRole("button", { name: "Bearbeiten" }));
    await user.click(await screen.findByRole("button", { name: "Speichern" }));

    await waitFor(() => expect(reloadMock).toHaveBeenCalledTimes(1));
    expect(reloadMock.mock.calls[0][2]).toEqual({ text: ZVOOVE_ALIGNMENT_REMINDER, tone: "success" });
  });

  test("a no-op save says so and does not refresh", async () => {
    const user = userEvent.setup();
    const actions = makeActions({
      saveSection: vi.fn().mockResolvedValue({ success: true, outcome: "no_change", changedLabels: [], zvooveReminder: false }),
    });
    render(
      <EditableSection applicantId={APPLICANT_ID} section="address" actions={actions} canEdit>
        <Read />
      </EditableSection>,
    );

    await user.click(screen.getByRole("button", { name: "Bearbeiten" }));
    await user.click(await screen.findByRole("button", { name: "Speichern" }));

    expect(await screen.findByRole("status")).toHaveTextContent("keine Änderungen");
    expect(reloadMock).not.toHaveBeenCalled();
  });

  test("server validation errors appear on the field and the form stays open", async () => {
    const user = userEvent.setup();
    const actions = makeActions({
      saveSection: vi.fn().mockResolvedValue({
        success: false,
        kind: "validation",
        fieldErrors: { contactPhone: "Bitte geben Sie eine gültige Telefonnummer ein." },
      }),
    });
    render(
      <EditableSection applicantId={APPLICANT_ID} section="address" actions={actions} canEdit>
        <Read />
      </EditableSection>,
    );

    await user.click(screen.getByRole("button", { name: "Bearbeiten" }));
    await user.click(await screen.findByRole("button", { name: "Speichern" }));

    expect(await screen.findByText("Bitte geben Sie eine gültige Telefonnummer ein.")).toBeInTheDocument();
    expect(screen.getByRole("form", { name: "Adresse bearbeiten" })).toBeInTheDocument();
    expect(reloadMock).not.toHaveBeenCalled();
  });

  test("a stale-form conflict explains itself and Neu laden reloads the stored values", async () => {
    const user = userEvent.setup();
    const loadSection = vi
      .fn()
      .mockResolvedValueOnce({ status: "ok", values: ADDRESS_VALUES, version: "v1", dateContext: { today: "2026-10-08", year: 2026 } })
      .mockResolvedValueOnce({
        status: "ok",
        values: { ...ADDRESS_VALUES, street: "Von Kollegin geändert" },
        version: "v2",
        dateContext: { today: "2026-10-08", year: 2026 },
      });
    const actions = makeActions({
      loadSection,
      saveSection: vi.fn().mockResolvedValue({
        success: false,
        kind: "conflict",
        message: "Die Daten wurden zwischenzeitlich geändert. Bitte laden Sie den Abschnitt neu und prüfen Sie Ihre Änderungen.",
      }),
    });
    render(
      <EditableSection applicantId={APPLICANT_ID} section="address" actions={actions} canEdit>
        <Read />
      </EditableSection>,
    );

    await user.click(screen.getByRole("button", { name: "Bearbeiten" }));
    await user.click(await screen.findByRole("button", { name: "Speichern" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("zwischenzeitlich geändert");
    await user.click(screen.getByRole("button", { name: "Neu laden" }));

    await waitFor(() => expect(screen.getByLabelText(/Straße/)).toHaveValue("Von Kollegin geändert"));
    expect(loadSection).toHaveBeenCalledTimes(2);
  });

  test("when the load is refused (locked meanwhile) no form opens and the reason is shown", async () => {
    const user = userEvent.setup();
    const actions = makeActions({
      loadSection: vi.fn().mockResolvedValue({
        status: "blocked",
        message: "Bearbeitung nicht mehr möglich – bereits an Zvoove übertragen.",
      }),
    });
    render(
      <EditableSection applicantId={APPLICANT_ID} section="address" actions={actions} canEdit>
        <Read />
      </EditableSection>,
    );

    await user.click(screen.getByRole("button", { name: "Bearbeiten" }));

    // No form opens; the page reloads so it shows the real (locked) state, with the reason.
    await waitFor(() => expect(reloadMock).toHaveBeenCalledTimes(1));
    expect(reloadMock.mock.calls[0][2]).toEqual({
      text: "Bearbeitung nicht mehr möglich – bereits an Zvoove übertragen.",
      tone: "error",
    });
    expect(screen.queryByRole("form")).not.toBeInTheDocument();
  });
});

describe("OfficeEditableSection", () => {
  function ExportedToggle() {
    const { reportApplicantExported } = useApplicantExportState();
    return (
      <button type="button" onClick={reportApplicantExported}>
        Export ok
      </button>
    );
  }

  test("the Bearbeiten control disappears as soon as the page learns the applicant was exported", async () => {
    const user = userEvent.setup();
    render(
      <ApplicantExportStateProvider>
        <ExportedToggle />
        <OfficeEditableSection applicantId={APPLICANT_ID} section="address" actions={makeActions()} canEdit>
          <Read />
        </OfficeEditableSection>
      </ApplicantExportStateProvider>,
    );

    expect(screen.getByRole("button", { name: "Bearbeiten" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Export ok" }));
    expect(screen.queryByRole("button", { name: "Bearbeiten" })).not.toBeInTheDocument();
  });
});
