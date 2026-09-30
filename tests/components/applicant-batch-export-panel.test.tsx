// @vitest-environment jsdom
import { beforeEach, describe, expect, test, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApplicantBatchExportPanel } from "@/components/office/applicant-batch-export-panel";
import type { ApplicantListParams } from "@/lib/office/applicant-list-params";
import type { OfficeApplicantListItem } from "@/lib/office/applicants-list-service";

const refreshMock = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: refreshMock }),
}));

const { exportApplicantsToZvooveActionMock } = vi.hoisted(() => ({
  exportApplicantsToZvooveActionMock: vi.fn(),
}));
vi.mock("@/app/office/(dashboard)/applicants/actions", () => ({
  exportApplicantsToZvooveAction: exportApplicantsToZvooveActionMock,
}));
// Reached only through the shared result wording in zvoove-export-actions.tsx.
vi.mock("@/app/office/(dashboard)/applicants/[applicantId]/actions", () => ({
  exportApplicantToZvooveAction: vi.fn(),
}));

beforeEach(() => {
  refreshMock.mockReset();
  exportApplicantsToZvooveActionMock.mockReset();
});

const BASE_PARAMS: ApplicantListParams = {
  search: null,
  status: null,
  currentStatus: null,
  workflowStatus: null,
  page: 1,
  sortBy: "last_activity",
  sortDir: "desc",
};

function item(overrides: Partial<OfficeApplicantListItem>): OfficeApplicantListItem {
  return {
    applicantId: "11111111-1111-1111-1111-111111111111",
    firstName: "Anna",
    lastName: "Muster",
    email: "anna@example.invalid",
    status: "submitted",
    currentStep: 3,
    currentStatus: "employed",
    lastActivityAt: "2026-08-01T14:30:00Z",
    createdAt: "2026-07-01T00:00:00Z",
    workflowStatus: "export_ready",
    ...overrides,
  };
}

describe("ApplicantBatchExportPanel", () => {
  test("starts with nothing selected — button disabled at zero", () => {
    render(<ApplicantBatchExportPanel items={[item({})]} params={BASE_PARAMS} />);
    expect(screen.getByRole("button", { name: "0 Bewerber an zvoove übertragen" })).toBeDisabled();
  });

  test("checking one eligible applicant enables the button and updates its count", async () => {
    const user = userEvent.setup();
    render(<ApplicantBatchExportPanel items={[item({})]} params={BASE_PARAMS} />);

    const checkbox = screen.getByRole("checkbox", { name: /Anna Muster für den Batch-Export auswählen/ });
    await user.click(checkbox);

    expect(screen.getByRole("button", { name: "1 Bewerber an zvoove übertragen" })).toBeEnabled();
  });

  test("unchecking returns the button to disabled", async () => {
    const user = userEvent.setup();
    render(<ApplicantBatchExportPanel items={[item({})]} params={BASE_PARAMS} />);

    const checkbox = screen.getByRole("checkbox", { name: /Anna Muster für den Batch-Export auswählen/ });
    await user.click(checkbox);
    await user.click(checkbox);

    expect(screen.getByRole("button", { name: "0 Bewerber an zvoove übertragen" })).toBeDisabled();
  });

  test('"select all eligible" selects every export_ready applicant on the page but skips ineligible ones', async () => {
    const user = userEvent.setup();
    const eligible1 = item({ applicantId: "11111111-1111-1111-1111-111111111111", firstName: "Anna" });
    const eligible2 = item({ applicantId: "22222222-2222-2222-2222-222222222222", firstName: "Bernd", lastName: "Zwei" });
    const ineligible = item({
      applicantId: "33333333-3333-3333-3333-333333333333",
      firstName: "Clara",
      lastName: "Drei",
      workflowStatus: "supplied",
    });

    render(<ApplicantBatchExportPanel items={[eligible1, eligible2, ineligible]} params={BASE_PARAMS} />);

    const selectAll = screen.getByRole("checkbox", { name: "Alle exportbereiten Bewerber:innen auf dieser Seite auswählen" });
    await user.click(selectAll);

    expect(screen.getByRole("button", { name: "2 Bewerber an zvoove übertragen" })).toBeEnabled();
  });

  test("clicking select-all again deselects every eligible applicant", async () => {
    const user = userEvent.setup();
    render(<ApplicantBatchExportPanel items={[item({})]} params={BASE_PARAMS} />);

    const selectAll = screen.getByRole("checkbox", { name: "Alle exportbereiten Bewerber:innen auf dieser Seite auswählen" });
    await user.click(selectAll);
    expect(screen.getByRole("button", { name: "1 Bewerber an zvoove übertragen" })).toBeEnabled();

    await user.click(selectAll);
    expect(screen.getByRole("button", { name: "0 Bewerber an zvoove übertragen" })).toBeDisabled();
  });

  test("submits only the selected export_ready applicants' ids and shows each result by name", async () => {
    const user = userEvent.setup();
    const anna = item({ applicantId: "11111111-1111-1111-1111-111111111111" });
    const bernd = item({ applicantId: "22222222-2222-2222-2222-222222222222", firstName: "Bernd", lastName: "Zwei" });
    exportApplicantsToZvooveActionMock.mockResolvedValue({
      status: "completed",
      items: [{ applicantId: bernd.applicantId, result: { success: true, code: "exported", nextAction: "none" } }],
    });

    render(<ApplicantBatchExportPanel items={[anna, bernd]} params={BASE_PARAMS} />);
    await user.click(screen.getByRole("checkbox", { name: /Bernd Zwei für den Batch-Export auswählen/ }));
    await user.click(screen.getByRole("button", { name: "1 Bewerber an zvoove übertragen" }));

    expect(exportApplicantsToZvooveActionMock).toHaveBeenCalledWith([bernd.applicantId]);
    await waitFor(() =>
      expect(screen.getByRole("list", { name: "Ergebnis der zvoove-Übertragung" })).toHaveTextContent(
        "Bernd Zwei: Der Bewerber wurde erfolgreich an Zvoove übertragen.",
      ),
    );
    expect(refreshMock).toHaveBeenCalledTimes(1);
  });

  test("a selected applicant that is no longer export_ready after a refresh is not counted or submitted", async () => {
    const user = userEvent.setup();
    const { rerender } = render(<ApplicantBatchExportPanel items={[item({})]} params={BASE_PARAMS} />);
    await user.click(screen.getByRole("checkbox", { name: /Anna Muster für den Batch-Export auswählen/ }));
    expect(screen.getByRole("button", { name: "1 Bewerber an zvoove übertragen" })).toBeEnabled();

    rerender(<ApplicantBatchExportPanel items={[item({ workflowStatus: "exported" })]} params={BASE_PARAMS} />);

    expect(screen.getByRole("button", { name: "0 Bewerber an zvoove übertragen" })).toBeDisabled();
  });
});
