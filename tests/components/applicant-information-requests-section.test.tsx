// @vitest-environment jsdom
import { beforeEach, describe, expect, test, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApplicantInformationRequestsSection } from "@/components/office/applicant-information-requests-section";
import { ConnectedInformationRequestsSection } from "@/components/office/connected-information-requests-section";
import { InformationRequestsStateProvider } from "@/components/office/information-requests-state";
import type { OfficeInformationRequestEntry } from "@/lib/office/information-request-service";

const { refreshMock, createMock, retryMock, resolveMock } = vi.hoisted(() => ({
  refreshMock: vi.fn(),
  createMock: vi.fn(),
  retryMock: vi.fn(),
  resolveMock: vi.fn(),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: refreshMock }) }));
vi.mock("@/app/office/(dashboard)/applicants/[applicantId]/actions", () => ({
  createInformationRequestAction: createMock,
  retryInformationRequestDeliveryAction: retryMock,
  resolveInformationRequestAction: resolveMock,
}));

const APPLICANT = "11111111-1111-4111-8111-111111111111";

function entry(overrides: Partial<OfficeInformationRequestEntry> = {}): OfficeInformationRequestEntry {
  return {
    requestId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    message: "Bitte Steuer-ID nennen",
    recipientEmail: "anna@example.invalid",
    requestedByName: "Office Olga",
    createdAt: "2026-11-05T09:00:00Z",
    tokenExpiresAt: "2026-11-19T09:00:00Z",
    linkExpired: false,
    deliveryStatus: "sent",
    deliveryAttempts: 1,
    lastDeliveryAttemptAt: "2026-11-05T09:00:00Z",
    sentAt: "2026-11-05T09:00:01Z",
    lastErrorCode: null,
    answer: null,
    answeredAt: null,
    resolvedAt: null,
    resolvedByName: null,
    status: "awaiting",
    ...overrides,
  };
}

beforeEach(() => {
  refreshMock.mockReset();
  createMock.mockReset();
  retryMock.mockReset();
  resolveMock.mockReset();
});

describe("ApplicantInformationRequestsSection", () => {
  test("empty history", () => {
    render(<ApplicantInformationRequestsSection applicantId={APPLICANT} requests={[]} canRequest />);
    expect(screen.getByText("Es wurden noch keine Informationen angefordert.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Informationen anfordern" })).toBeInTheDocument();
  });

  test("an applicant who cannot receive a request has no request button", () => {
    render(<ApplicantInformationRequestsSection applicantId={APPLICANT} requests={[]} canRequest={false} />);
    expect(screen.queryByRole("button", { name: "Informationen anfordern" })).not.toBeInTheDocument();
  });

  test("distinguishes awaiting, answered and resolved and shows message, answer and timestamps", () => {
    render(
      <ApplicantInformationRequestsSection
        applicantId={APPLICANT}
        requests={[
          entry({ requestId: "b", message: "Frage B", status: "answered", answer: "Antwort B", answeredAt: "2026-11-05T10:00:00Z" }),
          entry({
            requestId: "c",
            message: "Frage C",
            status: "resolved",
            answer: "Antwort C",
            answeredAt: "2026-11-04T10:00:00Z",
            resolvedAt: "2026-11-04T11:00:00Z",
            resolvedByName: "Office Olga",
          }),
          entry({ requestId: "a", message: "Frage A" }),
        ]}
        canRequest
      />,
    );

    const items = screen.getAllByRole("listitem");
    expect(items).toHaveLength(3);
    expect(within(items[0]).getByText("Beantwortet – Prüfung offen")).toBeInTheDocument();
    expect(within(items[0]).getByText("Frage B")).toBeInTheDocument();
    expect(within(items[0]).getByText("Antwort B")).toBeInTheDocument();
    expect(within(items[0]).getByText(/Antwort \(05\.11\.2026/)).toBeInTheDocument();
    expect(within(items[1]).getByText("Erledigt")).toBeInTheDocument();
    expect(within(items[1]).getByText(/Erledigt am/)).toHaveTextContent("Office Olga");
    expect(within(items[2]).getByText("Wartet auf Antwort")).toBeInTheDocument();
    expect(within(items[2]).getByText("Noch keine Antwort.")).toBeInTheDocument();
  });

  test("every request has a stable anchor for the Aktualisierung link", () => {
    render(<ApplicantInformationRequestsSection applicantId={APPLICANT} requests={[entry({ requestId: "abc" })]} canRequest />);
    expect(document.getElementById("informationsanfrage-abc")).not.toBeNull();
    expect(document.getElementById("informationsanfragen")).not.toBeNull();
  });

  test("delivery status is shown honestly: sent, failed, unconfirmed, pending", () => {
    render(
      <ApplicantInformationRequestsSection
        applicantId={APPLICANT}
        requests={[
          entry({ requestId: "1", deliveryStatus: "sent" }),
          entry({ requestId: "2", deliveryStatus: "failed" }),
          entry({ requestId: "3", deliveryStatus: "unknown" }),
          entry({ requestId: "4", deliveryStatus: "pending" }),
        ]}
        canRequest
      />,
    );
    expect(screen.getByText("E-Mail versendet")).toBeInTheDocument();
    expect(screen.getByText("E-Mail fehlgeschlagen")).toBeInTheDocument();
    expect(screen.getByText("E-Mail-Versand unbestätigt")).toBeInTheDocument();
    expect(screen.getByText("E-Mail wird gesendet")).toBeInTheDocument();
  });

  test("resend is offered only for an awaiting request with a failed or unconfirmed delivery", () => {
    render(
      <ApplicantInformationRequestsSection
        applicantId={APPLICANT}
        requests={[
          entry({ requestId: "1", deliveryStatus: "sent" }),
          entry({ requestId: "2", deliveryStatus: "pending" }),
          entry({ requestId: "3", deliveryStatus: "failed" }),
          entry({ requestId: "4", deliveryStatus: "unknown", status: "answered", answer: "x", answeredAt: "2026-11-05T10:00:00Z" }),
        ]}
        canRequest
      />,
    );
    expect(screen.getAllByRole("button", { name: "E-Mail erneut senden" })).toHaveLength(1);
  });

  test("an expired, unanswered link is flagged", () => {
    render(<ApplicantInformationRequestsSection applicantId={APPLICANT} requests={[entry({ linkExpired: true })]} canRequest />);
    expect(screen.getByText("Link abgelaufen")).toBeInTheDocument();
  });

  test("resolve exists only for an answered request, asks for confirmation, and resolves exactly that request", async () => {
    resolveMock.mockResolvedValue({ success: true });
    const user = userEvent.setup();
    render(
      <ApplicantInformationRequestsSection
        applicantId={APPLICANT}
        requests={[
          entry({ requestId: "open" }),
          entry({ requestId: "answered", status: "answered", answer: "x", answeredAt: "2026-11-05T10:00:00Z" }),
          entry({ requestId: "done", status: "resolved", answer: "x", answeredAt: "2026-11-05T10:00:00Z", resolvedAt: "2026-11-05T11:00:00Z" }),
        ]}
        canRequest
      />,
    );

    expect(screen.getAllByRole("button", { name: "Als erledigt markieren" })).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "Als erledigt markieren" }));
    expect(resolveMock).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Bestätigen" }));

    expect(resolveMock).toHaveBeenCalledTimes(1);
    expect(resolveMock).toHaveBeenCalledWith(APPLICANT, "answered");
    expect(refreshMock).toHaveBeenCalledTimes(1);
  });

  test("a failed resolve shows the error and does not refresh", async () => {
    resolveMock.mockResolvedValue({ success: false, error: "Die Anfrage wurde noch nicht beantwortet." });
    const user = userEvent.setup();
    render(
      <ApplicantInformationRequestsSection
        applicantId={APPLICANT}
        requests={[entry({ status: "answered", answer: "x", answeredAt: "2026-11-05T10:00:00Z" })]}
        canRequest
      />,
    );
    await user.click(screen.getByRole("button", { name: "Als erledigt markieren" }));
    await user.click(screen.getByRole("button", { name: "Bestätigen" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("noch nicht beantwortet");
    expect(refreshMock).not.toHaveBeenCalled();
  });

  test("resend calls the action for that request and refreshes", async () => {
    retryMock.mockResolvedValue({ success: true, delivery: "sent" });
    const user = userEvent.setup();
    render(<ApplicantInformationRequestsSection applicantId={APPLICANT} requests={[entry({ requestId: "r1", deliveryStatus: "failed" })]} canRequest />);
    await user.click(screen.getByRole("button", { name: "E-Mail erneut senden" }));
    expect(retryMock).toHaveBeenCalledWith(APPLICANT, "r1");
    expect(refreshMock).toHaveBeenCalledTimes(1);
  });

  test("a new request can be created next to existing history and refreshes the page", async () => {
    createMock.mockResolvedValue({ success: true, requestId: "new", delivery: "sent", workflow: null });
    const user = userEvent.setup();
    render(<ApplicantInformationRequestsSection applicantId={APPLICANT} requests={[entry({ status: "resolved", answer: "x", answeredAt: "2026-11-05T10:00:00Z", resolvedAt: "2026-11-05T11:00:00Z" })]} canRequest />);

    await user.click(screen.getByRole("button", { name: "Informationen anfordern" }));
    await user.type(screen.getByLabelText(/Nachricht an die Bewerber:in/), "Noch eine Frage");
    await user.click(screen.getByRole("button", { name: "Anfrage senden" }));

    expect(createMock).toHaveBeenCalledWith(APPLICANT, "Noch eine Frage", expect.any(String));
    expect(refreshMock).toHaveBeenCalledTimes(1);
    expect(await screen.findByRole("status")).toHaveTextContent("per E-Mail versendet");
    expect(screen.getByText("Bitte Steuer-ID nennen")).toBeInTheDocument();
  });
});

describe("shared request history (no dependence on a router refresh)", () => {
  function snapshot(requests: OfficeInformationRequestEntry[], fetchedAt: number) {
    return { requests, fetchedAt };
  }

  test("a created request shows up from the action result even though the page data never refreshes", async () => {
    const created = entry({ requestId: "created", message: "Neue Frage" });
    createMock.mockResolvedValue({ success: true, requestId: "created", delivery: "sent", workflow: null, snapshot: snapshot([created], 2000) });
    const user = userEvent.setup();
    render(
      <InformationRequestsStateProvider initial={snapshot([], 1000)}>
        <ConnectedInformationRequestsSection applicantId={APPLICANT} fallback={[]} canRequest />
      </InformationRequestsStateProvider>,
    );
    expect(screen.getByText("Es wurden noch keine Informationen angefordert.")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Informationen anfordern" }));
    await user.type(screen.getByLabelText(/Nachricht an die Bewerber:in/), "Neue Frage");
    await user.click(screen.getByRole("button", { name: "Anfrage senden" }));

    expect(await screen.findByText("Wartet auf Antwort")).toBeInTheDocument();
    expect(screen.queryByText("Es wurden noch keine Informationen angefordert.")).not.toBeInTheDocument();
  });

  test("resolving updates the list from the action result", async () => {
    const answered = entry({ requestId: "r", status: "answered", answer: "x", answeredAt: "2026-11-05T10:00:00Z" });
    const resolved = { ...answered, status: "resolved" as const, resolvedAt: "2026-11-05T11:00:00Z" };
    resolveMock.mockResolvedValue({ success: true, snapshot: snapshot([resolved], 3000) });
    const user = userEvent.setup();
    render(
      <InformationRequestsStateProvider initial={snapshot([answered], 1000)}>
        <ConnectedInformationRequestsSection applicantId={APPLICANT} fallback={[answered]} canRequest />
      </InformationRequestsStateProvider>,
    );

    await user.click(screen.getByRole("button", { name: "Als erledigt markieren" }));
    await user.click(screen.getByRole("button", { name: "Bestätigen" }));

    expect(await screen.findByText(/Erledigt am/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Als erledigt markieren" })).not.toBeInTheDocument();
  });

  test("server data that is newer than an action result takes over; older data never moves the list backwards", async () => {
    const first = entry({ requestId: "one", message: "Eins" });
    const second = entry({ requestId: "two", message: "Zwei" });
    createMock.mockResolvedValue({ success: true, requestId: "one", delivery: "sent", workflow: null, snapshot: snapshot([first], 2000) });
    const user = userEvent.setup();
    const view = (initial: ReturnType<typeof snapshot>) => (
      <InformationRequestsStateProvider initial={initial}>
        <ConnectedInformationRequestsSection applicantId={APPLICANT} fallback={initial.requests} canRequest />
      </InformationRequestsStateProvider>
    );
    const { rerender } = render(view(snapshot([], 1000)));

    await user.click(screen.getByRole("button", { name: "Informationen anfordern" }));
    await user.type(screen.getByLabelText(/Nachricht an die Bewerber:in/), "Eins");
    await user.click(screen.getByRole("button", { name: "Anfrage senden" }));
    await screen.findByText("Eins");

    // A late refresh with OLDER data (read before the action) does not remove the new request.
    rerender(view(snapshot([], 1500)));
    expect(screen.getByText("Eins")).toBeInTheDocument();

    // A refresh read after the action wins.
    rerender(view(snapshot([second, first], 5000)));
    expect(screen.getByText("Zwei")).toBeInTheDocument();
  });
});

