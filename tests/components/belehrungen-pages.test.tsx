// @vitest-environment jsdom
import { beforeEach, describe, expect, test, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import type { ReactElement } from "react";

const { countsMock, listMock, exceptionsMock, employeeMock, resolveMock, notFoundMock, stateMock, progressMock, oshMock, completionMock, oshOpenMock, exportMock, invitationsMock, waitingMock, oshProblemsMock } = vi.hoisted(() => ({
  oshOpenMock: vi.fn(),
  exportMock: vi.fn(),
  invitationsMock: vi.fn(),
  waitingMock: vi.fn(),
  oshProblemsMock: vi.fn(),
  completionMock: vi.fn(),
  stateMock: vi.fn(),
  progressMock: vi.fn(),
  oshMock: vi.fn(),
  countsMock: vi.fn(),
  listMock: vi.fn(),
  exceptionsMock: vi.fn(),
  employeeMock: vi.fn(),
  resolveMock: vi.fn(),
  notFoundMock: vi.fn(() => {
    throw new Error("NEXT_NOT_FOUND");
  }),
}));

vi.mock("@/lib/office/belehrungen-service", () => ({
  getOfficeBelehrungenCounts: countsMock,
  listOfficeBelehrungen: listMock,
  listOfficeBelehrungInvitations: invitationsMock,
  listOfficeBelehrungWaiting: waitingMock,
  listOfficeBelehrungOshProblems: oshProblemsMock,
  listAutomaticInvitationExceptions: exceptionsMock,
  getOfficeBelehrungEmployee: employeeMock,
  getOfficeBelehrungProgress: progressMock,
}));
vi.mock("@/lib/office/belehrung-transfer-resolution-service", () => ({ listBelehrungTransferResolutions: vi.fn().mockResolvedValue([]) }));
vi.mock("@/lib/belehrungen/completion/service", () => ({ getOfficeCompletionDocument: completionMock }));
vi.mock("@/lib/zvoove/outbound/completion-export-rpc", () => ({ getOfficeCompletionExport: exportMock }));
vi.mock("@/lib/office/belehrung-osh-status", () => ({ getOfficeBelehrungOshStatus: oshMock }));
vi.mock("@/lib/zvoove/outbound/osh-export-rpc", () => ({ listOfficeOshExports: oshOpenMock }));
vi.mock("@/app/office/(dashboard)/belehrungen/osh-actions", () => ({ previewOshExportAction: vi.fn(), executeOshExportAction: vi.fn() }));
vi.mock("@/lib/office/belehrung-invitation-service", () => ({ getBelehrungInvitationState: stateMock }));
vi.mock("@/app/office/(dashboard)/belehrungen/actions", () => ({
  getInvitationTargetsAction: vi.fn(),
  sendInvitationsAction: vi.fn(),
  correctInvitationEmailAction: vi.fn(),
  retryBelehrungCompletionExportAction: vi.fn(),
  resolveBelehrungTransferErrorAction: vi.fn(),
}));
vi.mock("@/lib/belehrungen/config", () => ({ resolveBelehrungenSendMode: () => "preview" }));
vi.mock("@/lib/office/session", () => ({ resolveOfficeBranch: resolveMock }));
vi.mock("next/navigation", () => ({ notFound: notFoundMock, useRouter: () => ({ refresh: vi.fn() }) }));

import OfficeBelehrungenPage from "@/app/office/(dashboard)/belehrungen/page";
import OfficeBelehrungEmployeePage from "@/app/office/(dashboard)/belehrungen/[applicantId]/page";

const APPLICANT_ID = "11111111-1111-1111-1111-111111111111";
const COUNTS = {
  counts: { exportiert: 2, geschickt: 0, noch_offen: 0, abgegeben: 0 },
  monitor: { einladungen: 4, wartet_auf_mitarbeiter: 1, osh_fehler: 3 },
};

async function renderList(searchParams: Record<string, string | string[]> = {}) {
  const element = (await OfficeBelehrungenPage({ searchParams: Promise.resolve(searchParams) })) as ReactElement | null;
  if (element) render(element);
  return element;
}

beforeEach(() => {
  [countsMock, listMock, exceptionsMock, employeeMock, resolveMock, notFoundMock, stateMock, progressMock, oshMock, completionMock, oshOpenMock, exportMock, invitationsMock, waitingMock, oshProblemsMock].forEach((mock) => mock.mockClear());
  exportMock.mockResolvedValue(null);
  progressMock.mockResolvedValue(null);
  completionMock.mockResolvedValue(null);
  oshMock.mockResolvedValue([]);
  oshOpenMock.mockResolvedValue([]);
  resolveMock.mockResolvedValue({ valid: true, branch: "Mannheim", userId: "office-user-1" });
  countsMock.mockResolvedValue(COUNTS);
  exceptionsMock.mockResolvedValue([]);
  stateMock.mockResolvedValue({
    cycleStatus: null,
    invitationStatus: null,
    invitedAt: null,
    originalEmail: null,
    invitationEmail: null,
    emailOverridden: false,
    emailChangedAt: null,
    emailChangedByName: null,
    sendInFlight: false,
    unknownSends: [],
    events: [],
  });
});

describe("Belehrungen dashboard page", () => {
  test("lists the automatic first invitation exceptions with an actionable reason, scoped to the session", async () => {
    listMock.mockResolvedValue({ items: [], totalCount: 0, page: 1, pageSize: 25 });
    exceptionsMock.mockResolvedValue([
      { applicantId: APPLICANT_ID, firstName: "Erika", lastName: "Muster", reason: "missing_email", failedAttempts: 0, firstExportAt: "2026-11-20T10:00:00Z" },
      { applicantId: "99999999-9999-9999-9999-999999999999", firstName: "Max", lastName: "Mustermann", reason: "send_failed_exhausted", failedAttempts: 3, firstExportAt: "2026-11-20T11:00:00Z" },
    ]);
    await renderList();

    expect(exceptionsMock).toHaveBeenCalledWith("office-user-1", "Mannheim");
    const section = screen.getByTestId("automatic-exceptions");
    expect(within(section).getByText("Keine E-Mail-Adresse")).toBeInTheDocument();
    expect(within(section).getByText("Versand mehrfach fehlgeschlagen")).toBeInTheDocument();
    expect(within(section).getByText(/manuell senden/)).toBeInTheDocument();
    expect(within(section).getByRole("link", { name: "Erika Muster" })).toHaveAttribute("href", `/office/belehrungen/${APPLICANT_ID}`);
  });

  test("no exceptions: the section is not rendered", async () => {
    listMock.mockResolvedValue({ items: [], totalCount: 0, page: 1, pageSize: 25 });
    await renderList();
    expect(screen.queryByTestId("automatic-exceptions")).not.toBeInTheDocument();
  });

  test("opens on Geschickt, scoped to the session branch, with the three database-backed cards and no Exportiert", async () => {
    listMock.mockResolvedValue({
      items: [
        {
          applicantId: APPLICANT_ID,
          firstName: "Erika",
          lastName: "Muster",
          personalnummer: "100234",
          exportedAt: "2026-10-01T10:00:00Z",
          cycleStatus: null,
          invitedAt: null,
          folgebelehrungCompletedAt: null,
          sicherheitsbelehrungCompletedAt: null,
          submittedAt: null,
          nextRenewalDueOn: null,
        },
      ],
      totalCount: 2,
      page: 1,
      pageSize: 25,
    });
    await renderList();

    expect(countsMock).toHaveBeenCalledWith("Mannheim");
    expect(listMock).toHaveBeenCalledWith("Mannheim", "geschickt", 1);
    expect(screen.queryByRole("link", { name: /Exportiert/ })).toBeNull();
    expect(screen.getAllByRole("link").filter((a) => /^\d+(Geschickt|Offen|Abgegeben)$/.test(a.textContent ?? ""))).toHaveLength(3);
    expect(screen.getByRole("link", { name: "Erika Muster" })).toHaveAttribute(
      "href",
      `/office/belehrungen/${APPLICANT_ID}`,
    );
  });

  test("an unknown or stale ?view= (also exportiert) falls back to Geschickt; a malformed ?page= to page 1", async () => {
    listMock.mockResolvedValue({ items: [], totalCount: 0, page: 1, pageSize: 25 });
    await renderList({ view: "evil", page: "-3" });
    expect(listMock).toHaveBeenCalledWith("Mannheim", "geschickt", 1);
    listMock.mockClear();
    await renderList({ view: "exportiert" });
    expect(listMock).toHaveBeenCalledWith("Mannheim", "geschickt", 1);
  });

  test.each([
    ["geschickt", "Noch keine Belehrung verschickt"],
    ["noch_offen", "Keine offenen Belehrungen"],
    ["abgegeben", "Noch keine Belehrung abgegeben"],
  ])("the %s view shows its empty state when the database has no rows", async (view, title) => {
    listMock.mockResolvedValue({ items: [], totalCount: 0, page: 1, pageSize: 25 });
    await renderList({ view });

    expect(listMock).toHaveBeenCalledWith("Mannheim", view, 1);
    expect(screen.getByRole("heading", { name: title })).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  test("renders nothing when the branch cannot be resolved (the layout is the access gate)", async () => {
    resolveMock.mockResolvedValue({ valid: false });
    const element = await renderList();

    expect(element).toBeNull();
    expect(countsMock).not.toHaveBeenCalled();
    expect(listMock).not.toHaveBeenCalled();
  });

  test("a failed load propagates to the error boundary instead of rendering zero counts", async () => {
    countsMock.mockRejectedValue(new Error("Failed to load Belehrungen summary"));
    listMock.mockResolvedValue({ items: [], totalCount: 0, page: 1, pageSize: 25 });

    await expect(renderList()).rejects.toThrow("Failed to load Belehrungen summary");
  });
});

describe("Belehrungen employee page", () => {
  async function renderEmployee(applicantId: string) {
    const element = (await OfficeBelehrungEmployeePage({ params: Promise.resolve({ applicantId }) })) as ReactElement | null;
    if (element) render(element);
    return element;
  }

  test("shows exactly Name, Personalnummer, E-Mail and Telefon", async () => {
    employeeMock.mockResolvedValue({
      applicantId: APPLICANT_ID,
      firstName: "Erika",
      lastName: "Muster",
      personalnummer: "100234",
      email: "erika@example.invalid",
      phone: "+49 170 1234567",
    });
    await renderEmployee(APPLICANT_ID);

    expect(employeeMock).toHaveBeenCalledWith(APPLICANT_ID, "Mannheim");
    expect(within(screen.getByTestId("employee-fields")).getAllByRole("term").map((term) => term.textContent)).toEqual([
      "Name:",
      "Personalnummer:",
      "E-Mail:",
      "Telefon:",
    ]);
    expect(screen.getByText("100234")).toBeInTheDocument();
    expect(screen.getByText("erika@example.invalid")).toBeInTheDocument();
    expect(screen.getByText("+49 170 1234567")).toBeInTheDocument();
  });

  test("shows the completion PDF links once it is finalized, and nothing when none exists", async () => {
    employeeMock.mockResolvedValue({ applicantId: APPLICANT_ID, firstName: "Erika", lastName: "Muster", personalnummer: "1", email: null, phone: null });
    completionMock.mockResolvedValue({ state: "finalized", submittedAt: "2026-11-10T14:30:00Z", generatedAt: "2026-11-10T14:31:00Z", byteSize: 10, attemptCount: 1, errorCode: null, leaseExpired: false });
    await renderEmployee(APPLICANT_ID);
    expect(completionMock).toHaveBeenCalledWith(APPLICANT_ID, "Mannheim");
    expect(screen.getByRole("link", { name: "Öffnen" })).toHaveAttribute("href", `/office/belehrungen/${APPLICANT_ID}/completion`);
  });

  test("shows the zvoove OSH state per training, waiting while still a candidate", async () => {
    employeeMock.mockResolvedValue({ applicantId: APPLICANT_ID, firstName: "E", lastName: "M", personalnummer: "1", email: null, phone: null });
    oshMock.mockResolvedValue([
      { training: "sicherheit", status: "waiting_for_employee", validFrom: "2026-11-18", validTo: "2027-11-18" },
    ]);
    await renderEmployee(APPLICANT_ID);
    expect(screen.getByTestId("osh-status-sicherheit")).toHaveTextContent("Wartet auf Mitarbeiter-Anlage in zvoove");
  });

  const OPEN_ROW = {
    exportId: "22222222-2222-2222-2222-222222222222", applicantId: APPLICANT_ID, firstName: "E", lastName: "M", personalnummer: "1",
    training: "sicherheit", status: "pending", validFrom: "2026-11-18", validTo: "2027-11-18", attempts: 0, lastErrorCode: null,
    blockReason: null, zvooveResourceType: "employee",
  };
  const withOshStatus = () =>
    oshMock.mockResolvedValue([{ training: "sicherheit", status: "pending", validFrom: "2026-11-18", validTo: "2027-11-18" }]);

  test("offers the manual transfer for THIS employee's open OSH records only, never another employee's", async () => {
    employeeMock.mockResolvedValue({ applicantId: APPLICANT_ID, firstName: "E", lastName: "M", personalnummer: "1", email: null, phone: null });
    withOshStatus();
    oshOpenMock.mockResolvedValue([OPEN_ROW, { ...OPEN_ROW, exportId: "33333333-3333-3333-3333-333333333333", applicantId: "99999999-9999-9999-9999-999999999999" }]);
    await renderEmployee(APPLICANT_ID);
    expect(oshOpenMock).toHaveBeenCalledWith("Mannheim");
    const panel = screen.getByTestId("osh-manual-panel");
    expect(within(panel).getAllByRole("checkbox")).toHaveLength(1);
    expect(within(panel).getByRole("button", { name: /Prüfen/ })).toBeInTheDocument();
    // sending is never possible before the review step
    expect(within(panel).queryByRole("button", { name: /Bestätigen/ })).not.toBeInTheDocument();
  });

  test("shows a persistent identity block reason in German", async () => {
    employeeMock.mockResolvedValue({ applicantId: APPLICANT_ID, firstName: "E", lastName: "M", personalnummer: "1", email: null, phone: null });
    withOshStatus();
    oshOpenMock.mockResolvedValue([{ ...OPEN_ROW, blockReason: "identity_mismatch" }]);
    await renderEmployee(APPLICANT_ID);
    expect(screen.getByTestId("osh-manual-panel")).toHaveTextContent("passt nicht zu diesem Mitarbeiter");
  });

  test("no manual panel when nothing is open, and a failed load shows none rather than breaking the page", async () => {
    employeeMock.mockResolvedValue({ applicantId: APPLICANT_ID, firstName: "E", lastName: "M", personalnummer: "1", email: null, phone: null });
    withOshStatus();
    await renderEmployee(APPLICANT_ID);
    expect(screen.queryByTestId("osh-manual-panel")).not.toBeInTheDocument();
    oshOpenMock.mockResolvedValue("error");
    await renderEmployee(APPLICANT_ID);
  });

  describe("Belehrungsnachweis transfer to zvoove", () => {
    const BASE = { blockReason: null, lastErrorCode: null, attempts: 0, lastAttemptAt: null, exportedAt: null, canRetry: false };
    const employee = { applicantId: APPLICANT_ID, firstName: "E", lastName: "M", personalnummer: "1", email: null, phone: null };

    test("shows nothing before an export row exists", async () => {
      employeeMock.mockResolvedValue(employee);
      await renderEmployee(APPLICANT_ID);
      expect(exportMock).toHaveBeenCalledWith(APPLICANT_ID, "Mannheim");
      expect(screen.queryByTestId("belehrungen-completion-export-status")).not.toBeInTheDocument();
    });

    test.each([
      ["pending", "Ausstehend"],
      ["in_flight", "Wird übertragen"],
      ["exported", "Erfolgreich übertragen"],
      ["blocked_employee", "Nicht übertragen – Mitarbeiter:in"],
      ["blocked_identity", "Identitätsprüfung fehlgeschlagen"],
      ["failed", "Übertragung fehlgeschlagen"],
    ])("shows %s as '%s' next to the completed Belehrung", async (status, label) => {
      employeeMock.mockResolvedValue(employee);
      completionMock.mockResolvedValue({ state: "finalized", submittedAt: "2026-11-10T14:30:00Z", generatedAt: "2026-11-10T14:31:00Z", byteSize: 10, attemptCount: 1, errorCode: null, leaseExpired: false });
      exportMock.mockResolvedValue({ ...BASE, status, blockReason: status === "blocked_employee" ? "employee_converted" : status === "blocked_identity" ? "identity_mismatch" : null });
      await renderEmployee(APPLICANT_ID);
      expect(screen.getByTestId("completion-export-status")).toHaveTextContent(label);
      // The PDF itself stays reachable whatever the transfer says.
      expect(screen.getByRole("link", { name: "Öffnen" })).toBeInTheDocument();
    });

    test("an employee block explains itself in German and offers no retry", async () => {
      employeeMock.mockResolvedValue(employee);
      exportMock.mockResolvedValue({ ...BASE, status: "blocked_employee", blockReason: "employee_converted", canRetry: false });
      await renderEmployee(APPLICANT_ID);
      expect(screen.getByTestId("completion-export-detail")).toHaveTextContent("Die Person wird bereits als Mitarbeiter:in geführt");
      expect(screen.queryByRole("button", { name: "Übertragung erneut versuchen" })).not.toBeInTheDocument();
    });

    test("a retryable failure shows the retry action, the last attempt and a closed reason, never raw details", async () => {
      employeeMock.mockResolvedValue(employee);
      exportMock.mockResolvedValue({ ...BASE, status: "failed", lastErrorCode: "zvoove_read_failed", attempts: 2, lastAttemptAt: "2026-11-20T10:00:00Z", canRetry: true });
      await renderEmployee(APPLICANT_ID);
      expect(screen.getByRole("button", { name: "Übertragung erneut versuchen" })).toBeInTheDocument();
      expect(screen.getByTestId("completion-export-detail")).toHaveTextContent("zvoove war nicht erreichbar");
      expect(screen.getByText(/Letzter Versuch/)).toBeInTheDocument();
      expect(screen.getByTestId("belehrungen-completion-export-status").textContent).not.toMatch(/zvoove_read_failed/);
    });

    test("shows the successful transfer time", async () => {
      employeeMock.mockResolvedValue(employee);
      exportMock.mockResolvedValue({ ...BASE, status: "exported", exportedAt: "2026-11-20T10:05:00Z" });
      await renderEmployee(APPLICANT_ID);
      expect(screen.getByText(/Übertragen am/)).toBeInTheDocument();
    });
  });

  test("shows no OSH section before any submission", async () => {
    employeeMock.mockResolvedValue({ applicantId: APPLICANT_ID, firstName: "E", lastName: "M", personalnummer: "1", email: null, phone: null });
    await renderEmployee(APPLICANT_ID);
    expect(screen.queryByTestId("belehrungen-osh-status")).not.toBeInTheDocument();
  });

  test("lays the four fields out vertically in ONE column at every breakpoint and wraps long values", async () => {
    employeeMock.mockResolvedValue({
      applicantId: APPLICANT_ID,
      firstName: "Erika",
      lastName: "Muster",
      personalnummer: "100234",
      email: "a-very-long-address-without-any-break-opportunity@subdomain.example-company-name.invalid",
      phone: "+49 170 1234567",
    });
    await renderEmployee(APPLICANT_ID);

    const list = within(screen.getByTestId("employee-fields")).getAllByRole("term")[0].closest("dl")!;
    expect(list.className).toContain("flex-col");
    expect(list.className).not.toMatch(/grid/);
    expect(list.className).not.toMatch(/(sm|md|lg|xl):/);
    expect(list.children).toHaveLength(4);
    // Rows are plain block flex rows stacked directly under each other.
    const rowOrder = Array.from(list.children).map((row) => row.firstElementChild!.textContent);
    expect(rowOrder).toEqual(["Name:", "Personalnummer:", "E-Mail:", "Telefon:"]);

    const email = screen.getByText(/a-very-long-address/);
    expect(email.tagName).toBe("DD");
    expect(email.className).toContain("overflow-wrap:anywhere");
    expect(email.parentElement!.className).toContain("min-w-0");
    expect(email.previousElementSibling!.textContent).toBe("E-Mail:");
  });

  test("missing email/phone render as a dash", async () => {
    employeeMock.mockResolvedValue({
      applicantId: APPLICANT_ID,
      firstName: "Erika",
      lastName: "Muster",
      personalnummer: "100234",
      email: null,
      phone: "  ",
    });
    await renderEmployee(APPLICANT_ID);

    expect(within(screen.getByTestId("employee-fields")).getAllByText("–")).toHaveLength(2);
  });

  test("a malformed id is a 404 without ever querying the database", async () => {
    await expect(renderEmployee("not-a-uuid")).rejects.toThrow("NEXT_NOT_FOUND");
    expect(employeeMock).not.toHaveBeenCalled();
  });

  test("an unknown / other-branch / not-exported employee (service returns null) is a 404", async () => {
    employeeMock.mockResolvedValue(null);
    await expect(renderEmployee(APPLICANT_ID)).rejects.toThrow("NEXT_NOT_FOUND");
  });
});

describe("Belehrungen monitoring tabs (Office)", () => {
  const INVITATION_ROW = {
    invitationId: "inv-1",
    applicantId: APPLICANT_ID,
    firstName: "Erika",
    lastName: "Muster",
    personalnummer: "100234",
    origin: "manual",
    invitationState: "sent",
    attemptedAt: "2026-11-20T10:00:00Z",
    sentAt: "2026-11-20T10:00:05Z",
    revokedAt: null,
    cycleNumber: 1,
    sendKind: "initial",
    sendStatus: "sent",
    sendResolved: false,
    errorCode: null,
  };
  const ok = <T,>(items: T[], totalCount = items.length, page = 1) => ({
    status: "ok" as const,
    result: { items, totalCount, page, pageSize: 25 },
  });

  test("shows the three monitoring tabs with their counts next to the four cards", async () => {
    listMock.mockResolvedValue({ items: [], totalCount: 0, page: 1, pageSize: 25 });
    await renderList();

    const nav = screen.getByRole("navigation", { name: "Überwachung" });
    expect(within(nav).getByRole("link", { name: /Einladungen/ })).toHaveTextContent("4");
    expect(within(nav).getByRole("link", { name: /Wartet auf Mitarbeiter Status/ })).toHaveTextContent("1");
    expect(within(nav).getByRole("link", { name: /Übertragungsfehler/ })).toHaveTextContent("3");
    expect(within(nav).getByRole("link", { name: /Einladungen/ })).toHaveAttribute("href", "/office/belehrungen?view=einladungen");
  });

  test("Einladungen: origin, send date and provider status; acceptance is never called delivery", async () => {
    invitationsMock.mockResolvedValue(
      ok([
        INVITATION_ROW,
        { ...INVITATION_ROW, invitationId: "inv-2", origin: "automatic", invitationState: "failed", sentAt: null, sendStatus: "failed", errorCode: "MISSING_API_KEY_CONFIG" },
        { ...INVITATION_ROW, invitationId: "inv-3", invitationState: "pending", sentAt: null, sendStatus: "unknown", errorCode: "claim_expired" },
      ]),
    );
    await renderList({ view: "einladungen" });

    expect(invitationsMock).toHaveBeenCalledWith("Mannheim", 1);
    expect(listMock).not.toHaveBeenCalled();
    const rows = screen.getAllByTestId("monitor-row");
    expect(rows).toHaveLength(3);
    expect(within(rows[0]).getByTestId("provider-status")).toHaveTextContent("Vom E-Mail-Anbieter angenommen (Zustellung nicht bestätigt)");
    expect(within(rows[0]).getByText("Manuell")).toBeInTheDocument();
    expect(within(rows[1]).getByText("Automatisch")).toBeInTheDocument();
    expect(within(rows[1]).getByText(/Systemkonfiguration unvollständig \(E-Mail-Dienst\)/)).toBeInTheDocument();
    expect(within(rows[2]).getByTestId("provider-status")).toHaveTextContent("Ausgang unklar");
    // No claim of delivery anywhere for a provider acceptance.
    expect(within(rows[0]).queryByText(/^Zugestellt/i)).not.toBeInTheDocument();
    expect(within(rows[0]).getByRole("link", { name: "Erika Muster" })).toHaveAttribute("href", `/office/belehrungen/${APPLICANT_ID}`);
  });

  test("Wartet auf Mitarbeiter: completion date, trainings with OSH status and the reason for waiting", async () => {
    waitingMock.mockResolvedValue(
      ok([
        {
          applicantId: APPLICANT_ID,
          firstName: "Erika",
          lastName: "Muster",
          personalnummer: "100234",
          completedAt: "2026-11-19T09:00:00Z",
          reason: "candidate_not_converted",
          trainings: [
            { training: "folgebelehrung", status: "pending", validFrom: "2026-11-19", validTo: "2027-11-19" },
            { training: "sicherheit", status: "pending", validFrom: "2026-11-18", validTo: "2027-11-18" },
          ],
        },
      ]),
    );
    await renderList({ view: "wartet_auf_mitarbeiter" });

    expect(waitingMock).toHaveBeenCalledWith("Mannheim", 1);
    const row = screen.getByTestId("monitor-row");
    expect(within(row).getByText(/Sicherheitsbelehrung:/)).toBeInTheDocument();
    expect(within(row).getByText(/Folgebelehrung Infektionsschutz:/)).toBeInTheDocument();
    expect(within(row).getAllByText("Ausstehend")).toHaveLength(2);
    expect(within(row).getByText(/noch als Bewerber geführt/)).toBeInTheDocument();
  });

  test("OSH-Fehler: actionable explanations, an identity marker, and no retry or write controls", async () => {
    oshProblemsMock.mockResolvedValue(
      ok([
        {
          exportId: "e1", applicantId: APPLICANT_ID, firstName: "Erika", lastName: "Muster", personalnummer: "100234",
          training: "sicherheit", status: "reconciliation_required", reason: "reconciliation_required",
          errorCode: "duplicate_remote_records", attempts: 1, identityMismatch: false, blockReason: null, completedAt: "2026-11-19T09:00:00Z",
          validFrom: "2026-11-18", validTo: "2027-11-18",
        },
        {
          exportId: "e2", applicantId: APPLICANT_ID, firstName: "Erika", lastName: "Muster", personalnummer: "100234",
          training: "folgebelehrung", status: "failed", reason: "export_failed",
          errorCode: "preread_http_404", attempts: 2, identityMismatch: false, blockReason: null, completedAt: "2026-11-19T09:00:00Z",
          validFrom: "2026-11-19", validTo: "2027-11-19",
        },
        {
          exportId: "e3", applicantId: APPLICANT_ID, firstName: "Erika", lastName: "Muster", personalnummer: "100234",
          training: "sicherheit", status: "pending", reason: "mapping_missing",
          errorCode: null, attempts: 0, identityMismatch: false, blockReason: null, completedAt: null, validFrom: "2026-11-18", validTo: "2027-11-18",
        },
      ]),
    );
    await renderList({ view: "osh_fehler" });

    const rows = screen.getAllByTestId("monitor-row");
    expect(within(rows[0]).getByText("Manuelle Prüfung in zvoove erforderlich")).toBeInTheDocument();
    expect(within(rows[0]).getByText(/mehrere identische Einträge/)).toBeInTheDocument();
    expect(within(rows[1]).getByText("Identität")).toBeInTheDocument();
    expect(within(rows[1]).getByText(/kennt die gespeicherte Mitarbeiter-ID nicht/)).toBeInTheDocument();
    expect(within(rows[2]).getByText("Keine OSH-Zuordnung freigegeben")).toBeInTheDocument();

    const section = screen.getByRole("region", { name: "Übertragungsfehler" });
    // Only the (disabled) pagination placeholders are buttons; there is no actionable control.
    expect(within(section).queryAllByRole("button").filter((b) => !(b as HTMLButtonElement).disabled)).toHaveLength(0);
    expect(within(section).queryAllByRole("checkbox")).toHaveLength(0);
    expect(within(section).queryByText(/erneut senden|Retry|Wiederholen/i)).not.toBeInTheDocument();
  });

  describe("Übertragungsfehler: Typ column and the Erledigt action", () => {
    const rowBase = {
      applicantId: APPLICANT_ID, firstName: "Erika", lastName: "Muster", personalnummer: "100234",
      identityMismatch: false, completedAt: null, attempts: 2,
    };
    const osh = { ...rowBase, kind: "osh" as const, exportId: "o1", training: "sicherheit" as const, status: "failed", reason: "export_failed" as const, errorCode: "post_http_500", blockReason: null, validFrom: "2026-11-18", validTo: "2027-11-18" };
    const completion = { ...rowBase, kind: "completion" as const, exportId: "c1", training: null, status: "blocked_identity", reason: "blocked" as const, errorCode: null, blockReason: "identity_mismatch", validFrom: null, validTo: null };

    test("OSH and completion-document errors are told apart in the Typ column", async () => {
      oshProblemsMock.mockResolvedValue(ok([osh, completion]));
      await renderList({ view: "osh_fehler" });
      const rows = screen.getAllByTestId("monitor-row");
      expect(rows.map((r) => r.getAttribute("data-kind"))).toEqual(["osh", "completion"]);
      expect(within(rows[0]).getByTestId("transfer-kind")).toHaveTextContent("OSH-Termine");
      expect(within(rows[1]).getByTestId("transfer-kind")).toHaveTextContent("Belehrungsnachweis (PDF)");
      expect(within(rows[1]).getByText(/Personalnummer in zvoove stimmt nicht/)).toBeInTheDocument();
      expect(within(rows[1]).queryByText(/OSH-Einträge/)).toBeNull();
    });

    test("an ordinary Office account sees no Erledigt action", async () => {
      resolveMock.mockResolvedValue({ valid: true, branch: "Mannheim", userId: "office-user-1", role: "office" });
      oshProblemsMock.mockResolvedValue(ok([osh, completion]));
      await renderList({ view: "osh_fehler" });
      expect(screen.queryAllByTestId("resolve-transfer-error")).toHaveLength(0);
    });

    test("an Administrator sees one Erledigt action per error row", async () => {
      resolveMock.mockResolvedValue({ valid: true, branch: "Mannheim", userId: "admin-1", role: "admin" });
      oshProblemsMock.mockResolvedValue(ok([osh, completion]));
      await renderList({ view: "osh_fehler" });
      expect(screen.getAllByTestId("resolve-transfer-error")).toHaveLength(2);
    });
  });

  test("OSH-Fehler: a blocked record is 'Gesperrt', separate from 'Übertragung fehlgeschlagen', with its German reason and no raw code", async () => {
    const base = {
      applicantId: APPLICANT_ID, firstName: "Erika", lastName: "Muster", personalnummer: "100234",
      training: "sicherheit" as const, attempts: 2, identityMismatch: false, completedAt: null,
      validFrom: "2026-11-18", validTo: "2027-11-18",
    };
    oshProblemsMock.mockResolvedValue(
      ok([
        { ...base, exportId: "g1", status: "pending", reason: "blocked", errorCode: null, blockReason: "identity_name_match_unconfirmed" },
        { ...base, exportId: "g2", status: "failed", reason: "blocked", errorCode: "post_http_404", blockReason: "identity_unresolvable" },
        { ...base, exportId: "g3", status: "failed", reason: "export_failed", errorCode: "post_http_500", blockReason: null },
        { ...base, exportId: "g4", status: "pending", reason: "blocked", errorCode: null, blockReason: "a_future_reason" },
      ]),
    );
    await renderList({ view: "osh_fehler" });

    const rows = screen.getAllByTestId("monitor-row");
    expect(rows).toHaveLength(4);
    expect(rows.map((r) => r.getAttribute("data-reason"))).toEqual(["blocked", "blocked", "export_failed", "blocked"]);
    expect(within(rows[0]).getByText("Gesperrt")).toBeInTheDocument();
    expect(within(rows[0]).getByTestId("osh-block-reason")).toHaveTextContent(/Nur der Name stimmt überein/);
    expect(within(rows[0]).getByText("Identität")).toBeInTheDocument();
    // blocked AND failed: shown once, as Gesperrt, never also as failed.
    expect(within(rows[1]).getByText("Gesperrt")).toBeInTheDocument();
    expect(within(rows[1]).queryByText("Übertragung fehlgeschlagen")).toBeNull();
    expect(within(rows[1]).queryByText("Fehlgeschlagen")).toBeNull();
    expect(within(rows[1]).getByTestId("osh-block-reason")).toHaveTextContent(/nicht gefunden/);
    // a plain failure keeps its own wording and has no block sentence.
    expect(within(rows[2]).getByText("Übertragung fehlgeschlagen")).toBeInTheDocument();
    expect(within(rows[2]).queryByText("Gesperrt")).toBeNull();
    expect(within(rows[2]).queryByTestId("osh-block-reason")).toBeNull();
    // an unknown block reason still reads as a block, with the safe fallback.
    expect(within(rows[3]).getByText("Gesperrt")).toBeInTheDocument();
    expect(within(rows[3]).getByTestId("osh-block-reason")).toHaveTextContent(/Der Grund ist hier nicht bekannt/);
    const text = screen.getByRole("region", { name: "Übertragungsfehler" }).textContent ?? "";
    for (const raw of ["identity_name_match_unconfirmed", "identity_unresolvable", "a_future_reason", "post_http_404", "post_http_500"]) {
      expect(text).not.toContain(raw);
    }
  });

  test("Wartet auf Mitarbeiter: states that the employee status is the last synchronised one", async () => {
    waitingMock.mockResolvedValue(
      ok([
        {
          applicantId: APPLICANT_ID, firstName: "Erika", lastName: "Muster", personalnummer: "100234",
          completedAt: "2026-11-19T09:00:00Z", reason: "candidate_not_converted",
          trainings: [{ training: "sicherheit", status: "pending", validFrom: "2026-11-18", validTo: "2027-11-18" }],
        },
      ]),
    );
    await renderList({ view: "wartet_auf_mitarbeiter" });
    expect(screen.getByTestId("monitor-note")).toHaveTextContent("Mitarbeiterstatus laut letzter zvoove-Synchronisierung.");
  });

  test("OSH-Fehler: a Package 3 block reason is a German sentence; unknown reasons fall back; raw codes never show", async () => {
    const base = {
      applicantId: APPLICANT_ID, firstName: "Erika", lastName: "Muster", personalnummer: "100234",
      training: "sicherheit" as const, attempts: 1, identityMismatch: false, completedAt: null,
      validFrom: "2026-11-18", validTo: "2027-11-18",
    };
    oshProblemsMock.mockResolvedValue(
      ok([
        { ...base, exportId: "b1", status: "failed", reason: "export_failed", errorCode: "post_http_500", blockReason: "identity_mismatch" },
        { ...base, exportId: "b2", status: "failed", reason: "export_failed", errorCode: "something_unmapped", blockReason: "brand_new_reason" },
        { ...base, exportId: "b3", status: "failed", reason: "export_failed", errorCode: "something_unmapped", blockReason: null },
      ]),
    );
    await renderList({ view: "osh_fehler" });

    const rows = screen.getAllByTestId("monitor-row");
    expect(within(rows[0]).getByTestId("osh-block-reason")).toHaveTextContent(/Personalnummer in zvoove passt nicht/);
    expect(within(rows[0]).getByText("Identität")).toBeInTheDocument();
    expect(within(rows[1]).getByTestId("osh-block-reason")).toHaveTextContent(/Der Grund ist hier nicht bekannt/);
    expect(within(rows[2]).queryByTestId("osh-block-reason")).toBeNull();
    const text = screen.getByRole("region", { name: "Übertragungsfehler" }).textContent ?? "";
    for (const raw of ["identity_mismatch", "brand_new_reason", "something_unmapped", "post_http_500"]) {
      expect(text).not.toContain(raw);
    }
  });

  test.each([
    ["einladungen", () => invitationsMock, "Einladungen"],
    ["wartet_auf_mitarbeiter", () => waitingMock, "Wartet auf Mitarbeiter Status"],
    ["osh_fehler", () => oshProblemsMock, "Übertragungsfehler"],
  ])("%s: a failed loader renders an explicit error state, never an empty list", async (view, mock, label) => {
    mock().mockResolvedValue({ status: "error" });
    await renderList({ view });

    const error = screen.getByTestId("monitor-error");
    expect(within(error).getByRole("alert")).toHaveTextContent(`${label} konnte nicht geladen werden`);
    expect(error).toHaveTextContent("kein leeres Ergebnis");
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    expect(screen.queryByText(/^Keine Übertragungsfehler$|^Noch keine Einladung versendet$|^Niemand wartet/)).not.toBeInTheDocument();
    // The cards and tabs stay usable.
    expect(screen.getByRole("link", { name: /Geschickt/ })).toBeInTheDocument();
  });

  test.each([
    ["einladungen", () => invitationsMock, "Noch keine Einladung versendet"],
    ["wartet_auf_mitarbeiter", () => waitingMock, "Niemand wartet auf die Mitarbeiter-Anlage"],
    ["osh_fehler", () => oshProblemsMock, "Keine Übertragungsfehler"],
  ])("%s shows its empty state when there are no rows", async (view, mock, title) => {
    mock().mockResolvedValue(ok([]));
    await renderList({ view });
    expect(screen.getByRole("heading", { name: title })).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  test("pagination keeps the monitoring view in its links", async () => {
    invitationsMock.mockResolvedValue(ok([INVITATION_ROW], 60, 2));
    await renderList({ view: "einladungen", page: "2" });

    expect(invitationsMock).toHaveBeenCalledWith("Mannheim", 2);
    expect(screen.getByRole("link", { name: "Zurück" })).toHaveAttribute("href", "/office/belehrungen?view=einladungen");
    expect(screen.getByRole("link", { name: "Weiter" })).toHaveAttribute("href", "/office/belehrungen?view=einladungen&page=3");
  });

  test("the employee page shows an error, not an empty section, when the OSH status cannot be loaded", async () => {
    employeeMock.mockResolvedValue({ applicantId: APPLICANT_ID, firstName: "E", lastName: "M", personalnummer: "1", email: null, phone: null });
    oshMock.mockResolvedValue(null);
    const element = (await OfficeBelehrungEmployeePage({ params: Promise.resolve({ applicantId: APPLICANT_ID }) })) as ReactElement;
    render(element);
    expect(screen.getByTestId("belehrungen-osh-status-error")).toHaveTextContent("konnte nicht geladen werden");
    expect(screen.queryByTestId("belehrungen-osh-status")).not.toBeInTheDocument();
  });
});
