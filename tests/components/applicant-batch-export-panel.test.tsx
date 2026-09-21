// @vitest-environment jsdom
import { describe, expect, test, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApplicantBatchExportPanel } from "@/components/office/applicant-batch-export-panel";
import type { ApplicantListParams } from "@/lib/office/applicant-list-params";
import type { OfficeApplicantListItem } from "@/lib/office/applicants-list-service";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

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
    expect(screen.getByRole("button", { name: "Dokumente von 0 Bewerbern herunterladen" })).toBeDisabled();
  });

  test("checking one eligible applicant enables the button and updates its count", async () => {
    const user = userEvent.setup();
    render(<ApplicantBatchExportPanel items={[item({})]} params={BASE_PARAMS} />);

    const checkbox = screen.getByRole("checkbox", { name: /Anna Muster für den Batch-Export auswählen/ });
    await user.click(checkbox);

    expect(screen.getByRole("button", { name: "Dokumente von 1 Bewerber herunterladen" })).toBeEnabled();
  });

  test("unchecking returns the button to disabled", async () => {
    const user = userEvent.setup();
    render(<ApplicantBatchExportPanel items={[item({})]} params={BASE_PARAMS} />);

    const checkbox = screen.getByRole("checkbox", { name: /Anna Muster für den Batch-Export auswählen/ });
    await user.click(checkbox);
    await user.click(checkbox);

    expect(screen.getByRole("button", { name: "Dokumente von 0 Bewerbern herunterladen" })).toBeDisabled();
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

    expect(screen.getByRole("button", { name: "Dokumente von 2 Bewerbern herunterladen" })).toBeEnabled();
  });

  test("clicking select-all again deselects every eligible applicant", async () => {
    const user = userEvent.setup();
    render(<ApplicantBatchExportPanel items={[item({})]} params={BASE_PARAMS} />);

    const selectAll = screen.getByRole("checkbox", { name: "Alle exportbereiten Bewerber:innen auf dieser Seite auswählen" });
    await user.click(selectAll);
    expect(screen.getByRole("button", { name: "Dokumente von 1 Bewerber herunterladen" })).toBeEnabled();

    await user.click(selectAll);
    expect(screen.getByRole("button", { name: "Dokumente von 0 Bewerbern herunterladen" })).toBeDisabled();
  });
});
