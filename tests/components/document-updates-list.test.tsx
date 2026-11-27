// @vitest-environment jsdom
import { beforeEach, describe, expect, test, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DocumentUpdatesList } from "@/components/office/document-updates-list";
import type { OfficeDocumentUpdateItem } from "@/lib/office/dashboard-service";

const { completeMock, notRequiredMock, refreshMock } = vi.hoisted(() => ({ completeMock: vi.fn(), notRequiredMock: vi.fn(), refreshMock: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: refreshMock }) }));
vi.mock("@/app/office/(dashboard)/applicants/[applicantId]/actions", () => ({
  completeDocumentRequirementAction: completeMock,
  markDocumentNotRequiredAction: notRequiredMock,
}));

beforeEach(() => {
  completeMock.mockReset();
  notRequiredMock.mockReset();
  refreshMock.mockReset();
});

const ID = "11111111-1111-1111-1111-111111111111";

const ITEM: OfficeDocumentUpdateItem = {
  applicantId: ID,
  firstName: "Anna",
  lastName: "Muster",
  needsReview: true,
  notificationFailed: false,
  lastActivityAt: "2026-10-01T10:00:00Z",
  exported: false,
  manualWorkflowStatus: null,
  informationResponses: [],
  lifecycleStage: null,
  documents: [
    { requirementId: "req-work", documentType: "work_permit", state: "submitted", reason: "review", notificationFailed: false, since: "2026-10-01T10:00:00Z" },
    { requirementId: "req-school", documentType: "school_certificate", state: "waiting", reason: "rejected_by_lohn", notificationFailed: true, since: "2026-09-30T10:00:00Z" },
  ],
};

describe("DocumentUpdatesList", () => {
  test("shows the empty state", () => {
    render(<DocumentUpdatesList canResolveDocuments items={[]} />);
    expect(screen.getByText("Aktuell fehlen keine Dokumente und es gibt keine offenen Nachreichungen.")).toBeInTheDocument();
  });

  test("one row per applicant summarizing every document with its state", () => {
    render(<DocumentUpdatesList canResolveDocuments items={[ITEM]} />);

    expect(screen.getAllByRole("link")).toHaveLength(1);
    expect(screen.getByText("Anna Muster")).toBeInTheDocument();
    expect(screen.getByText("Arbeitserlaubnis")).toBeInTheDocument();
    expect(screen.getByText("Nachgereicht")).toBeInTheDocument();
    expect(screen.getByText("Schulbescheinigung")).toBeInTheDocument();
    expect(screen.getByText("Fehlt")).toBeInTheDocument();
    expect(screen.queryByText("Nachreichung offen")).not.toBeInTheDocument();
  });

  test("flags a failed notification email only on the affected document", () => {
    render(<DocumentUpdatesList canResolveDocuments items={[ITEM]} />);
    expect(screen.getAllByText("E-Mail fehlgeschlagen")).toHaveLength(1);
  });

  test("the row links to the normal applicant detail page", () => {
    render(<DocumentUpdatesList canResolveDocuments items={[ITEM]} />);
    expect(screen.getByRole("link", { name: /Anna Muster/ })).toHaveAttribute("href", `/office/applicants/${ID}?from=updates`);
  });

  test("a later page is carried so the detail page returns to it", () => {
    render(<DocumentUpdatesList canResolveDocuments items={[ITEM]} page={2} />);

    expect(screen.getByRole("link", { name: /Anna Muster/ })).toHaveAttribute(
      "href",
      `/office/applicants/${ID}?from=updates&page=2`,
    );
  });

  test("an applicant manually set to In Nachreichung shows the workflow status when no document is derived", () => {
    render(
      <DocumentUpdatesList canResolveDocuments
        items={[{ ...ITEM, documents: [], needsReview: false, manualWorkflowStatus: "missing_info_requested" }]}
      />,
    );
    expect(screen.getByText("In Nachreichung")).toBeInTheDocument();
  });

  test("the manual workflow status still shows when the only listed document is a missing one", () => {
    render(
      <DocumentUpdatesList canResolveDocuments
        items={[
          {
            ...ITEM,
            needsReview: false,
            manualWorkflowStatus: "missing_info_requested",
            documents: [
              { requirementId: "req-infection", documentType: "infection_protection_instruction", state: "missing", reason: "missing", notificationFailed: false, since: "2026-10-01T10:00:00Z" },
            ],
          },
        ]}
      />,
    );
    expect(screen.getByText("In Nachreichung", { exact: true })).toBeInTheDocument();
    expect(screen.getByText("Fehlt")).toBeInTheDocument();
  });

  test("the manual workflow status is not repeated next to derived Nachreichung rows", () => {
    render(<DocumentUpdatesList canResolveDocuments items={[{ ...ITEM, manualWorkflowStatus: "missing_info_requested" }]} />);
    expect(screen.queryByText("In Nachreichung", { exact: true })).not.toBeInTheDocument();
  });

  test("Erledigt is offered for every open Fehlt document (not for one awaiting review), one button each", () => {
    render(<DocumentUpdatesList canResolveDocuments items={[ITEM]} />);
    expect(screen.getAllByRole("button", { name: /als erledigt markieren/ })).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Schulbescheinigung als erledigt markieren" })).toHaveTextContent("Erledigt");
  });

  test("Erledigt asks for confirmation first and does nothing when cancelled", async () => {
    const user = userEvent.setup();
    render(<DocumentUpdatesList canResolveDocuments items={[ITEM]} />);

    await user.click(screen.getByRole("button", { name: "Schulbescheinigung als erledigt markieren" }));
    expect(completeMock).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Abbrechen" }));

    expect(completeMock).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Schulbescheinigung als erledigt markieren" })).toBeInTheDocument();
  });

  test("confirming completes exactly that requirement and refreshes the list", async () => {
    completeMock.mockResolvedValue({ success: true });
    const user = userEvent.setup();
    render(<DocumentUpdatesList canResolveDocuments items={[ITEM]} />);

    await user.click(screen.getByRole("button", { name: "Schulbescheinigung als erledigt markieren" }));
    await user.click(screen.getByRole("button", { name: "Bestätigen" }));

    await waitFor(() => expect(refreshMock).toHaveBeenCalled());
    expect(completeMock).toHaveBeenCalledTimes(1);
    expect(completeMock).toHaveBeenCalledWith(ID, "req-school");
  });

  test("a failed completion shows the error and does not refresh", async () => {
    completeMock.mockResolvedValue({ success: false, error: "Für dieses Dokument ist keine Nachreichung mehr offen." });
    const user = userEvent.setup();
    render(<DocumentUpdatesList canResolveDocuments items={[ITEM]} />);

    await user.click(screen.getByRole("button", { name: "Schulbescheinigung als erledigt markieren" }));
    await user.click(screen.getByRole("button", { name: "Bestätigen" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("keine Nachreichung mehr offen");
    expect(refreshMock).not.toHaveBeenCalled();
  });

  describe("applicant answers to information requests", () => {
    const REQ_NEW = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const REQ_OLD = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const ANSWER_ONLY: OfficeDocumentUpdateItem = {
      ...ITEM,
      documents: [],
      manualWorkflowStatus: null,
      lastActivityAt: "2026-11-05T10:00:00Z",
      informationResponses: [
        { requestId: REQ_NEW, answeredAt: "2026-11-05T10:00:00Z" },
        { requestId: REQ_OLD, answeredAt: "2026-11-04T10:00:00Z" },
      ],
    };

    test("shows the applicant name, the update type and the submission time in the same list", () => {
      render(<DocumentUpdatesList canResolveDocuments items={[ANSWER_ONLY]} />);

      expect(screen.getByText("Anna Muster")).toBeInTheDocument();
      expect(screen.getAllByText("Antwort auf Informationsanfrage")).toHaveLength(2);
      const firstAnswer = screen.getAllByRole("link", { name: "Antwort auf Informationsanfrage" })[0].closest("li");
      expect(firstAnswer).toHaveTextContent("05.11.2026, 11:00");
      expect(screen.getAllByText("Beantwortet")).toHaveLength(2);
    });

    test("each answer links to its own request on the applicant's detail page", () => {
      render(<DocumentUpdatesList canResolveDocuments items={[ANSWER_ONLY]} page={2} />);

      const links = screen.getAllByRole("link", { name: "Antwort auf Informationsanfrage" });
      expect(links.map((link) => link.getAttribute("href"))).toEqual([
        `/office/applicants/${ID}?from=updates&page=2#informationsanfrage-${REQ_NEW}`,
        `/office/applicants/${ID}?from=updates&page=2#informationsanfrage-${REQ_OLD}`,
      ]);
    });

    test("the applicant row itself still opens the normal detail page", () => {
      render(<DocumentUpdatesList canResolveDocuments items={[ANSWER_ONLY]} />);
      expect(screen.getByRole("link", { name: "Anna Muster" })).toHaveAttribute("href", `/office/applicants/${ID}?from=updates`);
    });

    test("documents and answers of one applicant share a row without disturbing each other", () => {
      render(
        <DocumentUpdatesList canResolveDocuments
          items={[{ ...ITEM, informationResponses: [{ requestId: REQ_NEW, answeredAt: "2026-11-05T10:00:00Z" }] }]}
        />,
      );
      expect(screen.getAllByRole("listitem").length).toBeGreaterThan(0);
      expect(screen.getByText("Arbeitserlaubnis")).toBeInTheDocument();
      expect(screen.getByText("Fehlt")).toBeInTheDocument();
      expect(screen.getByText("Antwort auf Informationsanfrage")).toBeInTheDocument();
      expect(screen.getAllByRole("button", { name: /als erledigt markieren/ })).toHaveLength(1);
    });
  });
});


describe("DocumentUpdatesList reasons", () => {
  test("spells out why each document is on the queue and flags exported applicants", () => {
    render(
      <DocumentUpdatesList canResolveDocuments
        items={[
          {
            ...ITEM,
            exported: true,
            documents: [
              { requirementId: "r1", documentType: "work_permit", state: "missing", reason: "missing", notificationFailed: false, since: null },
              { requirementId: "r2", documentType: "school_certificate", state: "waiting", reason: "rejected_by_lohn", notificationFailed: false, since: null },
            ],
          },
        ]}
      />,
    );
    expect(screen.getByText("Exportiert")).toBeInTheDocument();
    // never-uploaded and requested/rejected documents are both shown as plain "Fehlt"
    expect(screen.getAllByText("Fehlt")).toHaveLength(2);
    expect(screen.queryByText("Nachreichung offen")).not.toBeInTheDocument();
    expect(screen.getByText("Noch nicht hochgeladen")).toBeInTheDocument();
    expect(screen.getByText("Von Lohn abgelehnt, Ersatz fehlt")).toBeInTheDocument();
  });
});

describe("DocumentUpdatesList per-document actions", () => {
  const MIXED: OfficeDocumentUpdateItem = {
    ...ITEM,
    exported: true,
    documents: [
      { requirementId: "r-missing", documentType: "work_permit", state: "missing", reason: "missing", notificationFailed: false, since: null },
      { requirementId: "r-waiting", documentType: "school_certificate", state: "waiting", reason: "requested", notificationFailed: false, since: null },
      { requirementId: "r-review", documentType: "health_insurance_card", state: "submitted", reason: "review", notificationFailed: false, since: "2026-10-01T10:00:00Z" },
    ],
  };
  const OTHER_ID = "22222222-2222-2222-2222-222222222222";
  const OTHER: OfficeDocumentUpdateItem = {
    ...MIXED,
    applicantId: OTHER_ID,
    firstName: "Bernd",
    lastName: "Beispiel",
    exported: false,
    documents: [{ requirementId: "r-other", documentType: "work_permit", state: "missing", reason: "missing", notificationFailed: false, since: null }],
  };

  test("missing and waiting (both Fehlt): Erledigt and Nicht erforderlich; submitted (awaiting review): neither", () => {
    render(<DocumentUpdatesList canResolveDocuments items={[MIXED]} />);
    expect(screen.getByRole("button", { name: "Arbeitserlaubnis als nicht erforderlich markieren" })).toHaveTextContent("Nicht erforderlich");
    expect(screen.getByRole("button", { name: "Arbeitserlaubnis als erledigt markieren" })).toHaveTextContent("Erledigt");
    expect(screen.getByRole("button", { name: "Schulbescheinigung als erledigt markieren" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Schulbescheinigung als nicht erforderlich markieren" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Krankenversicherung.*(erledigt|nicht erforderlich)/ })).not.toBeInTheDocument();
    expect(screen.getAllByRole("button")).toHaveLength(4);
  });

  test("Erledigt on an automatically identified missing document (never requested) completes only that requirement of that applicant", async () => {
    completeMock.mockResolvedValue({ success: true });
    const user = userEvent.setup();
    render(<DocumentUpdatesList canResolveDocuments items={[MIXED, OTHER]} />);

    const otherRow = screen.getByText("Bernd Beispiel").closest("li") as HTMLElement;
    await user.click(within(otherRow).getByRole("button", { name: "Arbeitserlaubnis als erledigt markieren" }));
    expect(completeMock).not.toHaveBeenCalled();
    await user.click(within(otherRow).getByRole("button", { name: "Bestätigen" }));

    await waitFor(() => expect(completeMock).toHaveBeenCalledWith(OTHER_ID, "r-other"));
    expect(completeMock).toHaveBeenCalledTimes(1);
    expect(notRequiredMock).not.toHaveBeenCalled();
    await waitFor(() => expect(refreshMock).toHaveBeenCalled());
  });

  test("a refused Erledigt shows the error, does not refresh and leaves the confirmation open", async () => {
    completeMock.mockResolvedValue({ success: false, error: "Für dieses Dokument ist keine Nachreichung mehr offen." });
    const user = userEvent.setup();
    render(<DocumentUpdatesList canResolveDocuments items={[OTHER]} />);

    await user.click(screen.getByRole("button", { name: "Arbeitserlaubnis als erledigt markieren" }));
    await user.click(screen.getByRole("button", { name: "Bestätigen" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("keine Nachreichung mehr offen");
    expect(refreshMock).not.toHaveBeenCalled();
  });

  test("Nicht erforderlich acts on exactly the selected applicant and document, asks first, and refreshes", async () => {
    notRequiredMock.mockResolvedValue({ success: true });
    const user = userEvent.setup();
    render(<DocumentUpdatesList canResolveDocuments items={[MIXED, OTHER]} />);

    const otherRow = screen.getByText("Bernd Beispiel").closest("li") as HTMLElement;
    await user.click(within(otherRow).getByRole("button", { name: "Arbeitserlaubnis als nicht erforderlich markieren" }));
    expect(notRequiredMock).not.toHaveBeenCalled();
    await user.click(within(otherRow).getByRole("button", { name: "Bestätigen" }));

    await waitFor(() => expect(refreshMock).toHaveBeenCalled());
    expect(notRequiredMock).toHaveBeenCalledTimes(1);
    expect(notRequiredMock).toHaveBeenCalledWith(OTHER_ID, "r-other");
    expect(completeMock).not.toHaveBeenCalled();
  });

  test("a refused Nicht erforderlich shows the error and does not refresh", async () => {
    notRequiredMock.mockResolvedValue({ success: false, error: "Dieses Dokument wurde nicht gefunden." });
    const user = userEvent.setup();
    render(<DocumentUpdatesList canResolveDocuments items={[OTHER]} />);

    await user.click(screen.getByRole("button", { name: "Arbeitserlaubnis als nicht erforderlich markieren" }));
    await user.click(screen.getByRole("button", { name: "Bestätigen" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("nicht gefunden");
    expect(refreshMock).not.toHaveBeenCalled();
  });

  test("Erledigt on a waiting document of an exported applicant completes only that requirement", async () => {
    completeMock.mockResolvedValue({ success: true });
    const user = userEvent.setup();
    render(<DocumentUpdatesList canResolveDocuments items={[MIXED, OTHER]} />);

    await user.click(screen.getByRole("button", { name: "Schulbescheinigung als erledigt markieren" }));
    await user.click(screen.getByRole("button", { name: "Bestätigen" }));

    await waitFor(() => expect(completeMock).toHaveBeenCalledWith(ID, "r-waiting"));
    expect(completeMock).toHaveBeenCalledTimes(1);
    expect(notRequiredMock).not.toHaveBeenCalled();
  });

  test("nothing is completed or waived without a click", () => {
    render(<DocumentUpdatesList canResolveDocuments items={[MIXED, OTHER]} />);
    expect(completeMock).not.toHaveBeenCalled();
    expect(notRequiredMock).not.toHaveBeenCalled();
  });
});

describe("DocumentUpdatesList — ordinary Office user", () => {
  test("offers neither Erledigt nor Nicht erforderlich, while the rows and their status stay", () => {
    render(<DocumentUpdatesList items={[ITEM]} />);

    expect(screen.queryByRole("button", { name: /Erledigt/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Nicht erforderlich/ })).not.toBeInTheDocument();
    expect(screen.queryByTestId("document-actions")).not.toBeInTheDocument();
    expect(screen.getByRole("link")).toBeInTheDocument();
  });
});
