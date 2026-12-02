// @vitest-environment jsdom
import { describe, expect, test, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApplicantFilters } from "@/components/office/applicant-filters";
import type { ApplicantListParams } from "@/lib/office/applicant-list-params";

const pushMock = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: pushMock }),
}));
vi.mock("@/app/office/(dashboard)/applicants/actions", () => ({
  searchApplicantSuggestionsAction: vi.fn().mockResolvedValue({ success: true, items: [] }),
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

describe("ApplicantFilters", () => {
  test("has accessible labels for the search field and all three selects", () => {
    render(<ApplicantFilters current={BASE_PARAMS} />);

    expect(screen.getByLabelText("Suche")).toBeInTheDocument();
    expect(screen.getByLabelText("Bewerberstatus")).toBeInTheDocument();
    expect(screen.getByLabelText("Beschäftigungsstatus")).toBeInTheDocument();
    expect(screen.getByLabelText("Prüfstatus")).toBeInTheDocument();
  });

  test("submitting the search field navigates with the search param and resets to page 1", async () => {
    const user = userEvent.setup();
    render(<ApplicantFilters current={{ ...BASE_PARAMS, page: 3 }} />);

    await user.type(screen.getByLabelText("Suche"), "anna");
    await user.click(screen.getByRole("button", { name: "Suchen" }));

    expect(pushMock).toHaveBeenCalledWith("/office/applicants?search=anna");
  });

  test("submitting an empty search clears the search param", async () => {
    const user = userEvent.setup();
    render(<ApplicantFilters current={{ ...BASE_PARAMS, search: "anna" }} />);

    const input = screen.getByLabelText("Suche");
    await user.clear(input);
    await user.click(screen.getByRole("button", { name: "Suchen" }));

    expect(pushMock).toHaveBeenCalledWith("/office/applicants");
  });

  test("changing the status filter navigates immediately and resets to page 1", async () => {
    const user = userEvent.setup();
    render(<ApplicantFilters current={{ ...BASE_PARAMS, page: 2 }} />);

    await user.selectOptions(screen.getByLabelText("Bewerberstatus"), "Eingereicht");

    expect(pushMock).toHaveBeenCalledWith("/office/applicants?status=submitted");
  });

  test("selecting 'Alle' on the status filter clears the status param", async () => {
    const user = userEvent.setup();
    render(<ApplicantFilters current={{ ...BASE_PARAMS, status: "submitted" }} />);

    await user.selectOptions(screen.getByLabelText("Bewerberstatus"), "Alle");

    expect(pushMock).toHaveBeenCalledWith("/office/applicants");
  });

  test("changing the current-status filter navigates with the currentStatus param", async () => {
    const user = userEvent.setup();
    render(<ApplicantFilters current={BASE_PARAMS} />);

    await user.selectOptions(screen.getByLabelText("Beschäftigungsstatus"), "Auszubildende/r");

    expect(pushMock).toHaveBeenCalledWith("/office/applicants?currentStatus=apprentice");
  });

  test("changing the workflow-status filter navigates with the workflowStatus param", async () => {
    const user = userEvent.setup();
    render(<ApplicantFilters current={{ ...BASE_PARAMS, page: 2 }} />);

    await user.selectOptions(screen.getByLabelText("Prüfstatus"), "In Nachreichung");

    expect(pushMock).toHaveBeenCalledWith("/office/applicants?workflowStatus=missing_info_requested");
  });

  test("selecting 'Alle' on the workflow-status filter clears the workflowStatus param", async () => {
    const user = userEvent.setup();
    render(<ApplicantFilters current={{ ...BASE_PARAMS, workflowStatus: ["missing_info_requested"] }} />);

    await user.selectOptions(screen.getByLabelText("Prüfstatus"), "Alle");

    expect(pushMock).toHaveBeenCalledWith("/office/applicants");
  });

  test("status select never exposes a raw enum value as an option label", () => {
    render(<ApplicantFilters current={BASE_PARAMS} />);

    expect(screen.queryByText("in_progress")).not.toBeInTheDocument();
    expect(screen.queryByText("school_student")).not.toBeInTheDocument();
  });

  test("changing one filter preserves an already-active other filter", async () => {
    const user = userEvent.setup();
    render(<ApplicantFilters current={{ ...BASE_PARAMS, search: "anna" }} />);

    await user.selectOptions(screen.getByLabelText("Bewerberstatus"), "Eingereicht");

    expect(pushMock).toHaveBeenCalledWith("/office/applicants?search=anna&status=submitted");
  });

  describe("operational outcomes in the Bewerberstatus filter", () => {
    test("offers Nicht angetreten and Manuell erledigt next to the onboarding statuses", () => {
      render(<ApplicantFilters current={BASE_PARAMS} />);
      const options = Array.from((screen.getByLabelText("Bewerberstatus") as HTMLSelectElement).options).map((o) => o.textContent);
      expect(options).toEqual(expect.arrayContaining(["Nicht angetreten", "Manuell erledigt"]));
    });

    test("selecting an outcome navigates straight to it (status param, page 1, other filters kept)", async () => {
      pushMock.mockClear();
      const user = userEvent.setup();
      render(<ApplicantFilters current={{ ...BASE_PARAMS, page: 4, search: "anna" }} />);
      await user.selectOptions(screen.getByLabelText("Bewerberstatus"), "Nicht angetreten");
      expect(pushMock).toHaveBeenCalledWith("/office/applicants?search=anna&status=nicht_angetreten");
      pushMock.mockClear();
      await user.selectOptions(screen.getByLabelText("Bewerberstatus"), "Manuell erledigt");
      expect(pushMock).toHaveBeenCalledWith("/office/applicants?search=anna&status=manuell_erledigt");
    });

    test("the active outcome is shown as selected, and picking an onboarding status or Alle leaves the outcome", async () => {
      pushMock.mockClear();
      const user = userEvent.setup();
      render(<ApplicantFilters current={{ ...BASE_PARAMS, view: "manuell_erledigt" }} />);
      expect((screen.getByLabelText("Bewerberstatus") as HTMLSelectElement).value).toBe("manuell_erledigt");
      await user.selectOptions(screen.getByLabelText("Bewerberstatus"), "Eingereicht");
      expect(pushMock).toHaveBeenCalledWith("/office/applicants?status=submitted");
      pushMock.mockClear();
      await user.selectOptions(screen.getByLabelText("Bewerberstatus"), "Alle");
      expect(pushMock).toHaveBeenCalledWith("/office/applicants");
    });
  });
});
