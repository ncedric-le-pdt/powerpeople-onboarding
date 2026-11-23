// @vitest-environment jsdom
import { beforeEach, describe, expect, test, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DashboardNewSection } from "@/components/office/dashboard-new-section";
import { DashboardExportReadySection } from "@/components/office/dashboard-export-ready-section";
import { DashboardExportedSection } from "@/components/office/dashboard-exported-section";
import type { OfficeApplicantListItem } from "@/lib/office/applicants-list-service";

const { actionMock, refreshMock } = vi.hoisted(() => ({ actionMock: vi.fn(), refreshMock: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: refreshMock }) }));
vi.mock("@/app/office/(dashboard)/applicants/actions", () => ({ setOperationalOutcomeAction: actionMock }));

const A = "11111111-1111-1111-1111-111111111111";
const B = "22222222-2222-2222-2222-222222222222";

const NEW_ITEMS: OfficeApplicantListItem[] = [A, B].map((id, i) => ({
  applicantId: id,
  firstName: i === 0 ? "Anna" : "Berta",
  lastName: "Muster",
  email: `${i}@example.invalid`,
  status: "submitted",
  currentStep: 7,
  currentStatus: null,
  lastActivityAt: "2026-08-01T10:00:00Z",
  createdAt: "2026-07-30T10:00:00Z",
  workflowStatus: "new",
}));

beforeEach(() => {
  actionMock.mockReset();
  refreshMock.mockReset();
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
    this.removeAttribute("open");
  };
});

const rowOf = (name: string) => screen.getByText(name).closest('[data-testid="dashboard-row"]') as HTMLElement;

describe("dashboard rows: Nicht angetreten / Manuell erledigt", () => {
  test("actions appear next to the name only for applicants where they apply", () => {
    render(
      <DashboardNewSection
        items={NEW_ITEMS}
        actions={{ [A]: { canMarkNichtAngetreten: true, canMarkManuellErledigt: true }, [B]: { canMarkNichtAngetreten: false, canMarkManuellErledigt: false } }}
      />,
    );
    expect(within(rowOf("Anna Muster")).getByRole("button", { name: /Nicht angetreten/ })).toBeInTheDocument();
    expect(within(rowOf("Anna Muster")).getByRole("button", { name: /Manuell erledigt/ })).toBeInTheDocument();
    expect(within(rowOf("Berta Muster")).queryByRole("button")).not.toBeInTheDocument();
  });

  test("an action targets exactly the applicant of its row, after confirmation, and refreshes on success", async () => {
    actionMock.mockResolvedValue({ success: true, message: "Als „Nicht angetreten“ markiert." });
    const user = userEvent.setup();
    render(
      <DashboardNewSection
        items={NEW_ITEMS}
        actions={{ [A]: { canMarkNichtAngetreten: true, canMarkManuellErledigt: false }, [B]: { canMarkNichtAngetreten: true, canMarkManuellErledigt: false } }}
      />,
    );
    await user.click(within(rowOf("Berta Muster")).getByRole("button", { name: /Nicht angetreten/ }));
    expect(actionMock).not.toHaveBeenCalled(); // confirmation first
    await user.click(screen.getByRole("button", { name: "Bestätigen" }));
    await waitFor(() => expect(refreshMock).toHaveBeenCalledTimes(1));
    expect(actionMock).toHaveBeenCalledTimes(1);
    expect(actionMock).toHaveBeenCalledWith(B, "nicht_angetreten");
  });

  test("a failed action shows the error, does not refresh, and the dialog stays usable", async () => {
    actionMock.mockResolvedValue({ success: false, error: "Diese Aktion ist nicht mehr möglich." });
    const user = userEvent.setup();
    render(
      <DashboardExportReadySection
        items={[{ applicantId: A, firstName: "Anna", lastName: "Muster", exportReadyAt: "2026-08-01T10:00:00Z" }]}
        actions={{ [A]: { canMarkNichtAngetreten: false, canMarkManuellErledigt: true } }}
      />,
    );
    await user.click(screen.getByRole("button", { name: /Manuell erledigt/ }));
    await user.click(screen.getByRole("button", { name: "Bestätigen" }));
    expect(await screen.findByText("Diese Aktion ist nicht mehr möglich.")).toBeInTheDocument();
    expect(refreshMock).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Bestätigen" })).toBeEnabled();
  });

  test("a double click submits once", async () => {
    let resolve!: (v: { success: true; message: string }) => void;
    actionMock.mockReturnValue(new Promise((r) => (resolve = r)));
    const user = userEvent.setup();
    render(
      <DashboardExportedSection
        items={[{ applicantId: A, firstName: "Anna", lastName: "Muster", exportedAt: "2026-08-01T10:00:00Z" }]}
        actions={{ [A]: { canMarkNichtAngetreten: true, canMarkManuellErledigt: false } }}
      />,
    );
    await user.click(screen.getByRole("button", { name: /Nicht angetreten/ }));
    const confirm = screen.getByRole("button", { name: "Bestätigen" });
    await user.dblClick(confirm);
    expect(actionMock).toHaveBeenCalledTimes(1);
    resolve({ success: true, message: "ok" });
    await waitFor(() => expect(refreshMock).toHaveBeenCalledTimes(1));
  });

  test("rows wrap on narrow screens (responsive flex layout, name link stays a real link)", () => {
    render(<DashboardNewSection items={[NEW_ITEMS[0]]} actions={{ [A]: { canMarkNichtAngetreten: true, canMarkManuellErledigt: true } }} />);
    const row = rowOf("Anna Muster");
    expect(row.className).toMatch(/flex-wrap/);
    expect(row.firstElementChild!.className).toMatch(/flex-wrap/);
    expect(screen.getByRole("link", { name: "Anna Muster" })).toHaveAttribute("href", expect.stringContaining(A));
  });
});
