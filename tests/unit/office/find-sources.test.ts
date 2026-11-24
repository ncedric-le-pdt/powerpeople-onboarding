import { beforeEach, describe, expect, test, vi } from "vitest";

const { queue, reminders, exportsList, archived, applicants, invitations } = vi.hoisted(() => ({
  queue: vi.fn(), reminders: vi.fn(), exportsList: vi.fn(), archived: vi.fn(), applicants: vi.fn(), invitations: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/office/dashboard-service", () => ({ getOfficeDocumentUpdateQueue: queue }));
vi.mock("@/lib/office/document-reminder-service", () => ({ listOfficeDocumentReminderHistory: reminders }));
vi.mock("@/lib/office/export-history-service", () => ({ listOfficeExportActivity: exportsList }));
vi.mock("@/lib/office/applicants-list-service", () => ({ listOfficeApplicants: applicants }));
vi.mock("@/lib/office/invitations-service", () => ({ listOfficeInvitations: invitations, INVITATION_PAGE_SIZE: 25 }));
vi.mock("@/lib/office/archive-service", () => ({
  ARCHIVE_PAGE_SIZE: 25,
  listArchivedApplicants: archived,
  parseArchiveListParams: (raw: Record<string, string | undefined>) => ({ search: null, outcome: raw.outcome ?? null, page: 1, view: raw.view ?? "archive" }),
}));

import { findMatches } from "@/lib/office/find-sources";

const person = (n: number, first: string, last: string) => ({ applicantId: `a${n}`, firstName: first, lastName: last });

beforeEach(() => {
  queue.mockReset();
  reminders.mockReset();
  exportsList.mockReset();
  archived.mockReset();
  applicants.mockReset();
  invitations.mockReset();
});

describe("findMatches", () => {
  test("keeps all rows in order and reports the page of each match by stable id", async () => {
    // 60 rows: matches at index 3 (page 1), 30 (page 2), 55 (page 3)
    const rows = Array.from({ length: 60 }, (_, i) =>
      person(i, i === 3 || i === 30 || i === 55 ? `Mara${i}` : `Other${i}`, "Test"),
    );
    queue.mockResolvedValue(rows);
    const result = await findMatches("updates", "Mannheim", "mar", {});
    expect(result.matches.map((m) => [m.id, m.page])).toEqual([["a3", 1], ["a30", 2], ["a55", 3]]);
    expect(result.total).toBe(3);
    expect(queue).toHaveBeenCalledWith("Mannheim"); // branch of the session
  });

  test("archived applicants with unresolved issues are found in the issue queue", async () => {
    queue.mockResolvedValue([{ ...person(1, "Jürgen", "Müller"), lifecycleStage: "archive" }]);
    const result = await findMatches("updates", "Mannheim", "mueller", {});
    expect(result.matches).toEqual([{ id: "a1", page: 1, label: "Jürgen Müller" }]);
  });

  test("reads every page of a paginated source and matches across them", async () => {
    const mk = (n: number, name: string) => ({ reminderId: `r${n}`, firstName: name, lastName: "X" });
    reminders.mockImplementation(async (_b: string, page: number) =>
      page === 1
        ? { items: Array.from({ length: 100 }, (_, i) => mk(i, i === 2 ? "Maren" : "Zed")), totalCount: 130 }
        : { items: Array.from({ length: 30 }, (_, i) => mk(100 + i, i === 29 ? "Marc" : "Zed")), totalCount: 130 },
    );
    const result = await findMatches("communication", "Mannheim", "mar", {});
    expect(result.matches.map((m) => [m.id, m.page])).toEqual([["r2", 1], ["r129", 6]]);
  });

  test("the archive source keeps the view and the outcome filter", async () => {
    archived.mockResolvedValue({ items: [{ applicantId: "z1", firstName: "Mia", lastName: "K" }], totalCount: 1 });
    await findMatches("archive", "Mannheim", "mia", { view: "retention", outcome: "active" });
    expect(archived).toHaveBeenCalledWith("Mannheim", expect.objectContaining({ view: "retention", outcome: "active", search: null, page: 1 }));
  });

  test("no hit and a very large result set", async () => {
    queue.mockResolvedValue([person(1, "Anna", "B")]);
    expect((await findMatches("updates", "Mannheim", "zzz", {})).matches).toEqual([]);
    queue.mockResolvedValue(Array.from({ length: 700 }, (_, i) => person(i, "Mara", `N${i}`)));
    const big = await findMatches("updates", "Mannheim", "mara", {});
    expect(big.matches).toHaveLength(500);
    expect(big.total).toBe(700);
    expect(big.truncated).toBe(true);
  });
});

describe("applicants and invitations keep their richer own search", () => {
  const row = (id: string, first: string, email = `${id}@x.invalid`) => ({ applicantId: id, firstName: first, lastName: "L", email });

  test("applicants: rows are the list as displayed (filters, sort); matches are what the list search finds, e.g. by e-mail", async () => {
    const all = Array.from({ length: 30 }, (_, i) => row(`p${i}`, `Name${i}`));
    applicants.mockImplementation(async (_b: string, f: { search: string | null; sortBy: string; sortDir: string; page: number }) => {
      // the list RPC: unfiltered rows, or the rows whose e-mail contains the search term
      const list = f.search ? all.filter((r) => r.email.includes(f.search as string)) : all;
      const start = (f.page - 1) * 100;
      return { items: list.slice(start, start + 100), totalCount: list.length };
    });
    const result = await findMatches("applicants", "Mannheim", "p27@", { status: "submitted", sort: "name", dir: "asc" });
    expect(result.matches).toEqual([{ id: "p27", page: 2, label: "Name27 L" }]); // found by e-mail, page 2 of 25
    const call = applicants.mock.calls.find((c) => c[1].search === null)![1];
    expect(call).toMatchObject({ status: "submitted", sortBy: "name", sortDir: "asc", operationalView: "active" });
  });

  test("applicants: the history view and an active text filter apply to the displayed rows", async () => {
    applicants.mockResolvedValue({ items: [row("h1", "Hanna")], totalCount: 1 });
    await findMatches("applicants", "Mannheim", "han", { ansicht: "verlauf", search: "ha" });
    const searches = applicants.mock.calls.map((c) => [c[1].search, c[1].operationalView]);
    expect(searches).toContainEqual(["ha", "history"]); // displayed rows
    expect(searches).toContainEqual(["han", "history"]); // matches
  });

  test("invitations: matches by the invitation search, rows without a name stay addressable", async () => {
    const item = (id: string, first: string | null) => ({ inboundCandidateId: id, firstName: first, lastName: first ? "K" : null });
    invitations.mockImplementation(async (_b: string, p: { search: string | null }) => ({
      items: p.search ? [item("c2", "Mia")] : [item("c1", null), item("c2", "Mia")],
      totalCount: p.search ? 1 : 2,
      pageSize: 100,
    }));
    const result = await findMatches("invitations", "Mannheim", "mia", { category: "sent" });
    expect(result.matches).toEqual([{ id: "c2", page: 1, label: "Mia K" }]);
    expect(invitations.mock.calls[0][1]).toMatchObject({ category: "sent" });
  });
});
