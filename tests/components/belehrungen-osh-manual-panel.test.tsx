// @vitest-environment jsdom
import { beforeEach, describe, expect, test, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { BelehrungenOshManualPanel, type OshManualRowView } from "@/components/office/belehrungen-osh-manual-panel";
import { MANUAL_OSH_MAX } from "@/lib/office/belehrung-osh-manual-types";

const { previewMock, executeMock } = vi.hoisted(() => ({ previewMock: vi.fn(), executeMock: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock("@/app/office/(dashboard)/belehrungen/osh-actions", () => ({
  previewOshExportAction: previewMock,
  executeOshExportAction: executeMock,
}));

beforeEach(() => {
  previewMock.mockReset();
  executeMock.mockReset();
});

function row(overrides: Partial<OshManualRowView> & { exportId: string }): OshManualRowView {
  return {
    employee: "Tonale Portillo Consejo (100007289)",
    employeeName: "Tonale Portillo Consejo",
    personalnummer: "100007289",
    training: "Sicherheitsbelehrung",
    statusLabel: "Wartet auf Mitarbeiter-Anlage in zvoove",
    waitingForEmployee: true,
    ...overrides,
  };
}

const TONALE_ROWS: OshManualRowView[] = [
  row({ exportId: "e1", training: "Sicherheitsbelehrung" }),
  row({ exportId: "e2", training: "Folgebelehrung Infektionsschutz" }),
];

describe("BelehrungenOshManualPanel grouping by employee", () => {
  test("shows the employee name and Personalnummer once with both Belehrungen beneath", () => {
    render(<BelehrungenOshManualPanel rows={TONALE_ROWS} preselect={false} />);

    const groups = screen.getAllByTestId("osh-employee-group");
    expect(groups).toHaveLength(1);
    expect(screen.getAllByText("Tonale Portillo Consejo")).toHaveLength(1);
    expect(screen.getAllByText("(100007289)")).toHaveLength(1);
    expect(within(groups[0]).getByText("Sicherheitsbelehrung")).toBeInTheDocument();
    expect(within(groups[0]).getByText("Folgebelehrung Infektionsschutz")).toBeInTheDocument();
    expect(within(groups[0]).getAllByText("Wartet auf Mitarbeiter-Anlage in zvoove").length).toBeGreaterThanOrEqual(2);
  });

  test("each record keeps its own checkbox and selection", async () => {
    const user = userEvent.setup();
    render(<BelehrungenOshManualPanel rows={TONALE_ROWS} preselect={false} />);

    const first = screen.getByRole("checkbox", { name: /Sicherheitsbelehrung/ });
    const second = screen.getByRole("checkbox", { name: /Folgebelehrung Infektionsschutz/ });
    await user.click(first);

    expect(first).toBeChecked();
    expect(second).not.toBeChecked();
    expect(screen.getByRole("button", { name: /Prüfen/ })).toBeEnabled();
  });

  test("different employees get separate groups; different statuses of one employee stay separate per record", () => {
    render(
      <BelehrungenOshManualPanel
        preselect={false}
        rows={[
          row({ exportId: "a1", training: "Sicherheitsbelehrung" }),
          row({
            exportId: "b1",
            employee: "Ben Beispiel (100000001)",
            employeeName: "Ben Beispiel",
            personalnummer: "100000001",
            statusLabel: "Übertragung an zvoove ausstehend",
            waitingForEmployee: false,
          }),
          row({ exportId: "a2", training: "Folgebelehrung Infektionsschutz", statusLabel: "Übertragung an zvoove ausstehend", waitingForEmployee: false }),
        ]}
      />,
    );

    const groups = screen.getAllByTestId("osh-employee-group");
    expect(groups).toHaveLength(2);
    // the first appearance decides the order; a2 is grouped under its employee, not left behind
    expect(within(groups[0]).getByText("Tonale Portillo Consejo")).toBeInTheDocument();
    expect(within(groups[0]).getByText("Wartet auf Mitarbeiter-Anlage in zvoove")).toBeInTheDocument();
    expect(within(groups[0]).getByText("Übertragung an zvoove ausstehend")).toBeInTheDocument();
    expect(within(groups[0]).getByText("1 von 2 wartet auf Mitarbeiter-Anlage")).toBeInTheDocument();
    expect(within(groups[1]).getByText("Ben Beispiel")).toBeInTheDocument();
  });

  test("the maximum of selected records per operation still applies across groups", async () => {
    const user = userEvent.setup();
    const many = Array.from({ length: MANUAL_OSH_MAX + 3 }, (_, i) =>
      row({
        exportId: `x${i}`,
        employee: `Person ${i} (1000${i})`,
        employeeName: `Person ${i}`,
        personalnummer: `1000${i}`,
      }),
    );
    render(<BelehrungenOshManualPanel rows={many} preselect={false} />);

    for (const box of screen.getAllByRole("checkbox")) await user.click(box);

    expect(screen.getAllByRole("checkbox").filter((b) => (b as HTMLInputElement).checked)).toHaveLength(MANUAL_OSH_MAX);
  });

  test("review and result steps still name the employee for every record", async () => {
    const user = userEvent.setup();
    previewMock.mockResolvedValue({
      success: true,
      gateOpen: true,
      rows: [{ exportId: "e1", state: "eligible", blockReason: null, automaticAttemptsExhausted: false }],
    });
    render(<BelehrungenOshManualPanel rows={TONALE_ROWS} preselect={false} />);

    await user.click(screen.getByRole("checkbox", { name: /Sicherheitsbelehrung/ }));
    await user.click(screen.getByRole("button", { name: /Prüfen/ }));

    expect(await screen.findByTestId("osh-manual-review")).toHaveTextContent("Tonale Portillo Consejo (100007289): Sicherheitsbelehrung");
    expect(previewMock).toHaveBeenCalledWith(["e1"]);
  });

  test("rows without employee grouping data (single-employee page) stay a flat list", () => {
    render(
      <BelehrungenOshManualPanel
        preselect
        rows={[{ exportId: "s1", training: "Sicherheitsbelehrung", statusLabel: "Übertragung an zvoove ausstehend" }]}
      />,
    );
    expect(screen.queryByTestId("osh-employee-group")).not.toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: /Sicherheitsbelehrung/ })).toBeChecked();
  });
});
