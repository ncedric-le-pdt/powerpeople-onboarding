// @vitest-environment jsdom
import { describe, expect, test, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApplicantSearchAutocomplete } from "@/components/office/applicant-search-autocomplete";
import { searchApplicantSuggestionsAction } from "@/app/office/(dashboard)/applicants/actions";
import type { ApplicantListParams } from "@/lib/office/applicant-list-params";
import type { OfficeApplicantListItem } from "@/lib/office/applicants-list-service";

const pushMock = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: pushMock }),
}));

vi.mock("@/app/office/(dashboard)/applicants/actions", () => ({
  searchApplicantSuggestionsAction: vi.fn(),
}));

const mockedSearch = vi.mocked(searchApplicantSuggestionsAction);

const BASE_PARAMS: ApplicantListParams = {
  search: null,
  status: null,
  currentStatus: null,
  workflowStatus: null,
  page: 1,
  sortBy: "last_activity",
  sortDir: "desc",
};

function makeItem(overrides: Partial<OfficeApplicantListItem> = {}): OfficeApplicantListItem {
  return {
    applicantId: "11111111-1111-1111-1111-111111111111",
    firstName: "Anna",
    lastName: "Muster",
    email: "anna@example.invalid",
    status: "submitted",
    currentStep: 8,
    currentStatus: "employed",
    lastActivityAt: "2026-08-25T10:00:00Z",
    createdAt: "2026-08-01T10:00:00Z",
    workflowStatus: "new",
    ...overrides,
  };
}

/** Real timers, waited past the component's 250ms debounce. */
async function waitPastDebounce() {
  await new Promise((resolve) => setTimeout(resolve, 320));
}

describe("ApplicantSearchAutocomplete", () => {
  beforeEach(() => {
    pushMock.mockReset();
    mockedSearch.mockReset();
    mockedSearch.mockResolvedValue({ success: true, items: [] });
  });

  test("renders the Suche label and Suchen button, unchanged from the plain search box", () => {
    render(<ApplicantSearchAutocomplete current={BASE_PARAMS} />);

    expect(screen.getByLabelText("Suche", { exact: true })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Suchen" })).toBeInTheDocument();
  });

  test("typing debounces before calling the search action — not on every keystroke", async () => {
    const user = userEvent.setup();
    render(<ApplicantSearchAutocomplete current={BASE_PARAMS} />);

    await user.type(screen.getByLabelText("Suche", { exact: true }), "Anna");
    expect(mockedSearch).not.toHaveBeenCalled();

    await waitPastDebounce();
    expect(mockedSearch).toHaveBeenCalledTimes(1);
    expect(mockedSearch).toHaveBeenCalledWith("Anna");
  });

  test("shows matching suggestions with name, email, and status badge after the debounced fetch resolves", async () => {
    mockedSearch.mockResolvedValue({ success: true, items: [makeItem()] });
    const user = userEvent.setup();
    render(<ApplicantSearchAutocomplete current={BASE_PARAMS} />);

    await user.type(screen.getByLabelText("Suche", { exact: true }), "Anna");
    await waitFor(() => expect(screen.getByRole("option", { name: /Anna Muster/ })).toBeInTheDocument(), {
      timeout: 1000,
    });

    const option = screen.getByRole("option", { name: /Anna Muster/ });
    expect(option).toHaveTextContent("anna@example.invalid");
    expect(option).toHaveTextContent("Neu");
  });

  test("shows a 'Keine Treffer' row when the search returns no matches", async () => {
    const user = userEvent.setup();
    render(<ApplicantSearchAutocomplete current={BASE_PARAMS} />);

    await user.type(screen.getByLabelText("Suche", { exact: true }), "zzz");
    await waitFor(() => expect(screen.getByText("Keine Treffer")).toBeInTheDocument(), { timeout: 1000 });
  });

  test("clicking a suggestion navigates directly to that applicant's detail page", async () => {
    mockedSearch.mockResolvedValue({ success: true, items: [makeItem()] });
    const user = userEvent.setup();
    render(<ApplicantSearchAutocomplete current={BASE_PARAMS} />);

    await user.type(screen.getByLabelText("Suche", { exact: true }), "Anna");
    const option = await screen.findByRole("option", { name: /Anna Muster/ }, { timeout: 1000 });
    await user.click(option);

    expect(pushMock).toHaveBeenCalledWith("/office/applicants/11111111-1111-1111-1111-111111111111");
  });

  test("ArrowDown highlights a suggestion, and Enter on the highlighted suggestion navigates to it (not a form submit)", async () => {
    mockedSearch.mockResolvedValue({ success: true, items: [makeItem()] });
    const user = userEvent.setup();
    render(<ApplicantSearchAutocomplete current={BASE_PARAMS} />);

    const input = screen.getByLabelText("Suche", { exact: true });
    await user.type(input, "Anna");
    await screen.findByRole("option", { name: /Anna Muster/ }, { timeout: 1000 });

    await user.keyboard("{ArrowDown}");
    await user.keyboard("{Enter}");

    expect(pushMock).toHaveBeenCalledWith("/office/applicants/11111111-1111-1111-1111-111111111111");
    // Never ran the plain-search navigation instead.
    expect(pushMock).not.toHaveBeenCalledWith(expect.stringContaining("?search="));
  });

  test("Enter with nothing highlighted still runs the normal full-list search", async () => {
    const user = userEvent.setup();
    render(<ApplicantSearchAutocomplete current={BASE_PARAMS} />);

    const input = screen.getByLabelText("Suche", { exact: true });
    await user.type(input, "Anna{Enter}");

    expect(pushMock).toHaveBeenCalledWith("/office/applicants?search=Anna");
  });

  test("clicking the Suchen button runs the normal full-list search", async () => {
    const user = userEvent.setup();
    render(<ApplicantSearchAutocomplete current={BASE_PARAMS} />);

    await user.type(screen.getByLabelText("Suche", { exact: true }), "Anna");
    await user.click(screen.getByRole("button", { name: "Suchen" }));

    expect(pushMock).toHaveBeenCalledWith("/office/applicants?search=Anna");
  });

  test("Escape closes the dropdown without clearing the typed text", async () => {
    mockedSearch.mockResolvedValue({ success: true, items: [makeItem()] });
    const user = userEvent.setup();
    render(<ApplicantSearchAutocomplete current={BASE_PARAMS} />);

    const input = screen.getByLabelText("Suche", { exact: true });
    await user.type(input, "Anna");
    await screen.findByRole("option", { name: /Anna Muster/ }, { timeout: 1000 });

    await user.keyboard("{Escape}");

    expect(screen.queryByRole("option", { name: /Anna Muster/ })).not.toBeInTheDocument();
    expect(input).toHaveValue("Anna");
  });

  test("clicking outside the search box closes the dropdown", async () => {
    mockedSearch.mockResolvedValue({ success: true, items: [makeItem()] });
    const user = userEvent.setup();
    render(
      <div>
        <ApplicantSearchAutocomplete current={BASE_PARAMS} />
        <button type="button">outside</button>
      </div>,
    );

    await user.type(screen.getByLabelText("Suche", { exact: true }), "Anna");
    await screen.findByRole("option", { name: /Anna Muster/ }, { timeout: 1000 });

    await user.click(screen.getByRole("button", { name: "outside" }));

    expect(screen.queryByRole("option", { name: /Anna Muster/ })).not.toBeInTheDocument();
  });

  test("an out-of-order (stale) response is discarded — only the latest query's results are shown", async () => {
    let resolveFirst: (value: { success: true; items: OfficeApplicantListItem[] }) => void;
    const firstCallPromise = new Promise<{ success: true; items: OfficeApplicantListItem[] }>((resolve) => {
      resolveFirst = resolve;
    });

    mockedSearch.mockImplementationOnce(() => firstCallPromise);
    mockedSearch.mockImplementationOnce(async () => ({
      success: true,
      items: [makeItem({ applicantId: "22222222-2222-2222-2222-222222222222", firstName: "Bernd", lastName: "Zwei" })],
    }));

    const user = userEvent.setup();
    render(<ApplicantSearchAutocomplete current={BASE_PARAMS} />);
    const input = screen.getByLabelText("Suche", { exact: true });

    await user.type(input, "Ann");
    await waitPastDebounce();
    await user.type(input, "Bernd");
    await waitPastDebounce();

    // The second (newer) request's result should be visible…
    await waitFor(() => expect(screen.getByRole("option", { name: /Bernd Zwei/ })).toBeInTheDocument(), {
      timeout: 1000,
    });

    // …now let the first (older, slower) request resolve late.
    resolveFirst!({ success: true, items: [makeItem({ firstName: "Anna", lastName: "Muster" })] });
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Still showing Bernd, not overwritten by the stale Anna response.
    expect(screen.getByRole("option", { name: /Bernd Zwei/ })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: /Anna Muster/ })).not.toBeInTheDocument();
  });

  test("clearing the input closes the dropdown and stops suggesting, without calling the action for an empty query", async () => {
    mockedSearch.mockResolvedValue({ success: true, items: [makeItem()] });
    const user = userEvent.setup();
    render(<ApplicantSearchAutocomplete current={BASE_PARAMS} />);

    const input = screen.getByLabelText("Suche", { exact: true });
    await user.type(input, "Anna");
    await screen.findByRole("option", { name: /Anna Muster/ }, { timeout: 1000 });

    await user.clear(input);
    await waitPastDebounce();

    expect(screen.queryByRole("option", { name: /Anna Muster/ })).not.toBeInTheDocument();
    expect(mockedSearch).toHaveBeenCalledTimes(1);
  });

  test("a concluded applicant is suggested with its outcome instead of a workflow badge, and routes to the detail page", async () => {
    mockedSearch.mockResolvedValue({
      success: true,
      items: [
        makeItem({ applicantId: "22222222-2222-2222-2222-222222222222", lastName: "Fern", operationalOutcome: "manuell_erledigt" }),
        makeItem({ applicantId: "33333333-3333-3333-3333-333333333333", lastName: "Leer", notAttended: true }),
      ],
    });
    const user = userEvent.setup();
    render(<ApplicantSearchAutocomplete current={BASE_PARAMS} />);
    await user.type(screen.getByLabelText("Suche"), "fern");
    await waitPastDebounce();
    const badges = await screen.findAllByTestId("suggestion-outcome");
    expect(badges.map((b) => b.textContent)).toEqual(["Manuell erledigt", "Nicht angetreten"]);
    await user.click(screen.getByText(/Fern/));
    expect(pushMock).toHaveBeenCalledWith("/office/applicants/22222222-2222-2222-2222-222222222222");
  });
});
