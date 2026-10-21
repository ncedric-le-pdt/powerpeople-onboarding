import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

// review-service.ts is "server-only" and reads through profile-service,
// document-service and the admin client — all mocked here so only the
// display-row construction (Ticket P1-A2: Sozialversicherungsnummer
// masking) is exercised.
vi.mock("server-only", () => ({}));

const TAX_QUESTION_LABEL = "Steuer-ID bei anderem Arbeitgeber abgegeben und darüber abgerechnet";

const { loadBankDetailsDraftMock, loadPersonalDataDraftMock, allNullDraft, state } = vi.hoisted(() => ({
  loadBankDetailsDraftMock: vi.fn(),
  loadPersonalDataDraftMock: vi.fn(),
  // T2: per-test employment draft and applicant status (plain mutable
  // state rather than mock implementations, so mock clearing between
  // tests can't silently reset them).
  state: {
    employment: null as Record<string, unknown> | null,
    status: "in_progress",
  },
  // Every other section's fields are irrelevant here — an "all fields
  // NULL" draft, exactly like a freshly created applicant's.
  allNullDraft: (overrides: Record<string, unknown> = {}) =>
    new Proxy(overrides, {
      get: (target, key) => (key in target ? target[key as string] : null),
    }),
}));

vi.mock("@/lib/applicants/profile-service", () => ({
  loadPersonalDataDraft: loadPersonalDataDraftMock,
  loadAddressDraft: vi.fn(async () => allNullDraft()),
  loadEmploymentDraft: vi.fn(async () => allNullDraft(state.employment ?? {})),
  loadBankDetailsDraft: loadBankDetailsDraftMock,
  loadAdditionalInfoDraft: vi.fn(async () => allNullDraft({ isEuCitizen: true })),
}));

vi.mock("@/lib/applicants/document-service", () => ({
  loadApplicantDocumentsDraft: vi.fn(async () => ({ requirements: [], documents: [] })),
}));

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: (table: string) => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () =>
            table === "applicants"
              ? {
                  data: { email: "applicant@example.invalid", status: state.status, submitted_at: null, completed_at: null },
                  error: null,
                }
              : {
                  data: {
                    information_correct: false,
                    privacy_notice_acknowledged: false,
                    document_authenticity_confirmed: false,
                    privacy_notice_version: null,
                    declarations_confirmed_at: null,
                  },
                  error: null,
                },
        }),
      }),
    }),
  }),
}));

import { loadReviewDraft } from "@/lib/applicants/review-service";
import { identifyBankFromIban } from "@/lib/bank/directory";

const APPLICANT_ID = "11111111-1111-4111-8111-111111111111";
const RESUME_TOKEN_ID = "22222222-2222-4222-8222-222222222222";
const SOCIAL_SECURITY_NUMBER = "65170839J003";

async function loadBankTaxRows() {
  const draft = await loadReviewDraft(APPLICANT_ID, RESUME_TOKEN_ID);
  if (!draft) throw new Error("expected a review draft");
  const section = draft.sections.find((candidate) => candidate.id === "bank-tax");
  if (!section) throw new Error("expected a bank-tax section");
  return { draft, rows: section.rows };
}

describe("loadReviewDraft — Sozialversicherungsnummer (Ticket P1-A2)", () => {
  beforeEach(() => {
    loadBankDetailsDraftMock.mockReset();
    loadPersonalDataDraftMock.mockResolvedValue(allNullDraft());
  });

  test("a supplied value is shown masked, directly after Steuer-ID", async () => {
    loadBankDetailsDraftMock.mockResolvedValue({
      accountHolder: "Max Mustermann",
      iban: "DE89370400440532013000",
      taxId: null,
      socialSecurityNumber: SOCIAL_SECURITY_NUMBER,
    });

    const { draft, rows } = await loadBankTaxRows();

    // EIN-01C: a valid IBAN also shows the bank behind it (BANK-02) between IBAN and Steuer-ID.
    expect(rows.map((row) => row.label)).toEqual([
      "Kontoinhaber",
      "IBAN",
      "Bank",
      "BIC",
      "Steuer-ID",
      TAX_QUESTION_LABEL,
      "Sozialversicherungsnummer",
    ]);
    expect(rows[6].value).toBe("••••••••J003");
    expect(JSON.stringify(draft)).not.toContain(SOCIAL_SECURITY_NUMBER);
  });

  test("a missing value (NULL, e.g. an existing applicant) shows the placeholder", async () => {
    loadBankDetailsDraftMock.mockResolvedValue({
      accountHolder: "Max Mustermann",
      iban: "DE89370400440532013000",
      taxId: null,
      socialSecurityNumber: null,
    });

    const { rows } = await loadBankTaxRows();

    expect(rows.find((row) => row.label === "Sozialversicherungsnummer")?.value).toBe("–");
  });
});

describe("loadReviewDraft — Anrede (Ticket #79)", () => {
  async function personalRows(salutation: string | null) {
    loadPersonalDataDraftMock.mockResolvedValue(allNullDraft({ salutation }));
    const draft = await loadReviewDraft(APPLICANT_ID, RESUME_TOKEN_ID);
    if (!draft) throw new Error("expected a review draft");
    const section = draft.sections.find((candidate) => candidate.id === "personal-data");
    if (!section) throw new Error("expected a personal-data section");
    return section.rows;
  }

  test.each(["Herr", "Frau"])("shows the stored Anrede %s", async (value) => {
    const rows = await personalRows(value);
    expect(rows).toContainEqual({ label: "Anrede", value });
  });

  test("an applicant without Anrede (pre-feature) renders the placeholder, not an invented value", async () => {
    const rows = await personalRows(null);
    expect(rows).toContainEqual({ label: "Anrede", value: "–" });
  });
});

describe("loadReviewDraft — Beschäftigungsangaben (T2)", () => {
  const year = Number(
    new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Berlin", year: "numeric" }).format(new Date()),
  );

  const t2Complete = {
    currentStatus: "employed",
    hasSecondaryEmployment: false,
    secondaryEmploymentConfirmed: true,
    currentEmployerName: "Beispiel GmbH",
    currentEmploymentType: "part_time",
    hadTempAgencyEmployment18m: false,
    hadShortTermEmploymentThisYear: false,
    shortTermEmploymentYear: year,
    desiredStartDate: "2026-11-01",
  };

  async function employment(draft: Record<string, unknown> | null, status = "in_progress") {
    state.employment = draft;
    state.status = status;
    loadPersonalDataDraftMock.mockResolvedValue(allNullDraft());
    loadBankDetailsDraftMock.mockResolvedValue(allNullDraft());
    const review = await loadReviewDraft(APPLICANT_ID, RESUME_TOKEN_ID);
    if (!review) throw new Error("expected a review draft");
    const section = review.sections.find((candidate) => candidate.id === "employment");
    if (!section) throw new Error("expected an employment section");
    return { review, rows: section.rows };
  }

  beforeEach(() => {
    state.employment = null;
    state.status = "in_progress";
  });

  test("a complete Hauptbeschäftigung shows the collected rows only, in order, without the legacy rows", async () => {
    const { review, rows } = await employment(t2Complete);
    expect(rows).toEqual([
      { label: "Aktueller Status", value: "Hauptbeschäftigung" },
      { label: "Arbeitgeber", value: "Beispiel GmbH" },
      { label: "Beschäftigungsumfang", value: "Teilzeit" },
      { label: "Aktuelle Nebenbeschäftigung", value: "Nein" },
      { label: "Vorbeschäftigung über Personaldienstleister (letzte 18 Monate)", value: "Nein" },
      { label: `Kurzfristige Beschäftigung im Jahr ${year}`, value: "Nein" },
      { label: "Frühestmöglicher Eintrittstermin", value: "01.11.2026" },
    ]);
    expect(review.employmentNeedsAttention).toBe(false);
  });

  test("the three dead legacy rows are gone even when the legacy columns hold values", async () => {
    const { rows } = await employment({
      ...t2Complete,
      preferredEmploymentType: "minijob",
      weeklyHours: "20",
      employmentPriority: "primary",
    });
    const labels = rows.map((row) => row.label);
    expect(labels).not.toContain("Art der Beschäftigung");
    expect(labels).not.toContain("Gewünschte Wochenstunden");
    expect(labels).not.toContain("Haupt- oder Nebenbeschäftigung");
    expect(labels).not.toContain("Gewünschter Eintrittstermin");
  });

  test("Werkstudent, Nebenbeschäftigung details, Vorbeschäftigung Ja and short-term days", async () => {
    const { rows } = await employment({
      ...t2Complete,
      currentStatus: "working_student",
      currentEmploymentType: null,
      currentEmployerName: "Werk AG",
      hasSecondaryEmployment: true,
      secondaryEmploymentType: "other",
      secondaryEmploymentOther: "Nachhilfe",
      secondaryEmployerName: "Nachhilfe-Institut GmbH",
      hadTempAgencyEmployment18m: true,
      priorAgencyEmployerName: "ZA AG",
      priorAgencyFrom: "2025-03-01",
      priorAgencyTo: "2025-12-31",
      priorAgencyClientName: "Kunde GmbH",
      hadShortTermEmploymentThisYear: true,
      shortTermEmploymentDays: 20,
    });
    expect(rows).toEqual([
      { label: "Aktueller Status", value: "Werkstudent" },
      { label: "Arbeitgeber", value: "Werk AG" },
      { label: "Aktuelle Nebenbeschäftigung", value: "Ja" },
      { label: "Art der Nebenbeschäftigung", value: "Sonstiges" },
      { label: "Sonstige Nebenbeschäftigung", value: "Nachhilfe" },
      { label: "Arbeitgeber / Ausbildungsbetrieb (Nebenbeschäftigung)", value: "Nachhilfe-Institut GmbH" },
      { label: "Vorbeschäftigung über Personaldienstleister (letzte 18 Monate)", value: "Ja" },
      { label: "Personaldienstleister (Arbeitgeber)", value: "ZA AG" },
      { label: "Zeitraum", value: "01.03.2025 – 31.12.2025" },
      { label: "Kunde / Einsatzbetrieb", value: "Kunde GmbH" },
      { label: `Kurzfristige Beschäftigung im Jahr ${year}`, value: "Ja, 20 Tage" },
      { label: "Frühestmöglicher Eintrittstermin", value: "01.11.2026" },
    ]);
  });

  test("a typed Nebenbeschäftigung shows the employer row; 'Nein' shows none; a stale stored name is not shown", async () => {
    const typed = await employment({
      ...t2Complete,
      hasSecondaryEmployment: true,
      secondaryEmploymentType: "mini_job",
      secondaryEmployerName: "Neben GmbH",
    });
    expect(typed.rows).toContainEqual({
      label: "Arbeitgeber / Ausbildungsbetrieb (Nebenbeschäftigung)",
      value: "Neben GmbH",
    });
    expect(typed.review.employmentNeedsAttention).toBe(false);

    const no = await employment({ ...t2Complete, hasSecondaryEmployment: false, secondaryEmployerName: "stale" });
    expect(no.rows.map((row) => row.label)).not.toContain("Arbeitgeber / Ausbildungsbetrieb (Nebenbeschäftigung)");
  });

  test("an old Nebenbeschäftigung Ja without confirmation needs attention (the stored answer is shown unchanged); Nein does not", async () => {
    const old = await employment({
      ...t2Complete,
      hasSecondaryEmployment: true,
      secondaryEmploymentConfirmed: false,
      secondaryEmploymentType: "mini_job",
      secondaryEmployerName: "Neben GmbH",
    });
    expect(old.review.employmentNeedsAttention).toBe(true);
    expect(old.rows).toContainEqual({ label: "Aktuelle Nebenbeschäftigung", value: "Ja" });

    const nein = await employment({ ...t2Complete, hasSecondaryEmployment: false, secondaryEmploymentConfirmed: false });
    expect(nein.review.employmentNeedsAttention).toBe(false);
  });

  test("an in-progress applicant with a typed Nebenbeschäftigung and no employer name needs attention", async () => {
    const { review, rows } = await employment({
      ...t2Complete,
      hasSecondaryEmployment: true,
      secondaryEmploymentType: "part_time",
      secondaryEmployerName: null,
    });
    expect(review.employmentNeedsAttention).toBe(true);
    expect(rows).toContainEqual({ label: "Arbeitgeber / Ausbildungsbetrieb (Nebenbeschäftigung)", value: "–" });
  });

  test.each(["submitted", "completed", "archived"])(
    "a historical %s applicant with a full_time Nebenbeschäftigung and no employer name reads as Vollzeit and is never flagged",
    async (status) => {
      const { review, rows } = await employment(
        { ...t2Complete, hasSecondaryEmployment: true, secondaryEmploymentType: "full_time", secondaryEmployerName: null },
        status,
      );
      expect(rows).toContainEqual({ label: "Art der Nebenbeschäftigung", value: "Vollzeit" });
      expect(review.employmentNeedsAttention).toBe(false);
    },
  );

  test("apprentice shows Ausbildungsbetrieb; other shows Sonstiger Status", async () => {
    expect(
      (await employment({ ...t2Complete, currentStatus: "apprentice", apprenticeshipCompanyName: "Azubi AG" })).rows,
    ).toContainEqual({ label: "Ausbildungsbetrieb", value: "Azubi AG" });
    const otherRows = (await employment({ ...t2Complete, currentStatus: "other", otherCurrentStatus: "Praktikum" })).rows;
    expect(otherRows).toContainEqual({ label: "Sonstiger Status", value: "Praktikum" });
    expect(otherRows.map((row) => row.label)).not.toContain("Arbeitgeber");
  });

  test("a short-term answer from a previous year is labelled with its stored year and flags in-progress applicants", async () => {
    const { review, rows } = await employment({ ...t2Complete, shortTermEmploymentYear: year - 1 });
    expect(rows).toContainEqual({ label: `Kurzfristige Beschäftigung im Jahr ${year - 1}`, value: "Nein" });
    expect(review.employmentNeedsAttention).toBe(true);
  });

  test("an in-progress applicant with only pre-T2 answers needs attention", async () => {
    const { review } = await employment({ currentStatus: "employed", hasSecondaryEmployment: false });
    expect(review.employmentNeedsAttention).toBe(true);
  });

  test.each(["submitted", "completed", "archived"])(
    "a historical %s applicant with NULL T2 fields renders sensibly and is never flagged",
    async (status) => {
      const { review, rows } = await employment(
        { currentStatus: "employed", hasSecondaryEmployment: false, desiredStartDate: null },
        status,
      );
      expect(rows).toEqual([
        { label: "Aktueller Status", value: "Hauptbeschäftigung" },
        { label: "Aktuelle Nebenbeschäftigung", value: "Nein" },
        { label: "Frühestmöglicher Eintrittstermin", value: "–" },
      ]);
      expect(review.employmentNeedsAttention).toBe(false);
    },
  );
});

describe("loadReviewDraft — drifted Vorbeschäftigung period (T2, F7)", () => {
  // Berlin today pinned to 2026-10-06 -> rolling window start 2025-04-06.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-06T10:00:00Z"));
    state.employment = null;
    state.status = "in_progress";
    loadPersonalDataDraftMock.mockResolvedValue(allNullDraft());
    loadBankDetailsDraftMock.mockResolvedValue(allNullDraft());
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function answersWithPeriodEndingOn(to: string) {
    return {
      currentStatus: "job_seeking",
      hasSecondaryEmployment: false,
      hadTempAgencyEmployment18m: true,
      priorAgencyEmployerName: "ZA AG",
      priorAgencyFrom: "2024-01-01",
      priorAgencyTo: to,
      priorAgencyClientName: "Kunde GmbH",
      hadShortTermEmploymentThisYear: false,
      shortTermEmploymentYear: 2026,
    };
  }

  async function needsAttention(to: string, status = "in_progress") {
    state.employment = answersWithPeriodEndingOn(to);
    state.status = status;
    const review = await loadReviewDraft(APPLICANT_ID, RESUME_TOKEN_ID);
    if (!review) throw new Error("expected a review draft");
    return review;
  }

  test("in progress + Ja period still inside the window: not blocked", async () => {
    expect((await needsAttention("2026-01-31")).employmentNeedsAttention).toBe(false);
  });

  test("in progress + Ja period ending exactly on the window start: not drifted, not blocked", async () => {
    expect((await needsAttention("2025-04-06")).employmentNeedsAttention).toBe(false);
  });

  test("in progress + Ja period now completely outside the window: blocked, saved Ja/details still shown unchanged", async () => {
    const review = await needsAttention("2025-04-05");
    expect(review.employmentNeedsAttention).toBe(true);
    const rows = review.sections.find((section) => section.id === "employment")!.rows;
    expect(rows).toContainEqual({ label: "Vorbeschäftigung über Personaldienstleister (letzte 18 Monate)", value: "Ja" });
    expect(rows).toContainEqual({ label: "Zeitraum", value: "01.01.2024 – 05.04.2025" });
  });

  test.each(["submitted", "completed", "archived"])(
    "%s applicant with an old/drifted period is never blocked",
    async (status) => {
      expect((await needsAttention("2024-06-30", status)).employmentNeedsAttention).toBe(false);
    },
  );
});

describe("loadReviewDraft — bankNeedsAttention (BANK-01)", () => {
  async function bankFlag(bank: Record<string, unknown>, status = "in_progress") {
    state.status = status;
    loadPersonalDataDraftMock.mockResolvedValue(allNullDraft());
    loadBankDetailsDraftMock.mockResolvedValue(allNullDraft(bank));
    const review = await loadReviewDraft(APPLICANT_ID, RESUME_TOKEN_ID);
    if (!review) throw new Error("expected a review draft");
    return review.bankNeedsAttention;
  }

  afterEach(() => {
    state.status = "in_progress";
  });

  test.each([
    ["no bank data at all (existing incomplete draft)", {}],
    ["blank account holder", { accountHolder: "  ", iban: "DE89370400440532013000" }],
    ["invalid IBAN", { accountHolder: "Erika Beispiel", iban: "DE89370400440532013001" }],
  ])("in progress + %s: needs attention", async (_label, bank) => {
    expect(await bankFlag(bank)).toBe(true);
  });

  test("in progress + valid holder and IBAN: no attention", async () => {
    expect(await bankFlag({ accountHolder: "Erika Beispiel", iban: "DE89370400440532013000" })).toBe(false);
  });

  test.each(["submitted", "completed", "archived"])(
    "%s applicants are never flagged, even with invalid bank data",
    async (status) => {
      expect(await bankFlag({ accountHolder: "", iban: "x" }, status)).toBe(false);
    },
  );
});

describe("loadReviewDraft — bank facts on the Review page (EIN-01C)", () => {
  beforeEach(() => {
    loadBankDetailsDraftMock.mockReset();
    loadPersonalDataDraftMock.mockResolvedValue(allNullDraft());
  });

  const EMPTY = {
    status: null,
    bankCode: null,
    bankName: null,
    bic: null,
    directoryVersion: null,
    identifiedAt: null,
  };
  const draftWith = (iban: string | null, bankIdentification: typeof EMPTY | Record<string, unknown> = EMPTY) =>
    loadBankDetailsDraftMock.mockResolvedValue({
      accountHolder: "Max Mustermann",
      iban,
      taxId: null,
      socialSecurityNumber: null,
      bankIdentification,
    });
  const valueOf = (rows: { label: string; value: string }[], label: string) =>
    rows.find((row) => row.label === label)?.value;

  test("a stored identification is shown exactly as stored (what was determined when the IBAN was saved)", async () => {
    draftWith("DE89370400440532013000", {
      status: "identified",
      bankCode: "37040044",
      bankName: "Gespeicherte Testbank",
      bic: "TESTDEFFXXX",
      directoryVersion: "2020-01-01",
      identifiedAt: "2026-10-01T10:00:00Z",
    });
    const { rows } = await loadBankTaxRows();
    expect(valueOf(rows, "Bank")).toBe("Gespeicherte Testbank");
    expect(valueOf(rows, "BIC")).toBe("TESTDEFFXXX");
  });

  test("a stored bank without a published BIC says so", async () => {
    draftWith("DE89370400440532013000", {
      status: "identified",
      bankCode: "37040044",
      bankName: "Testbank",
      bic: null,
      directoryVersion: "2020-01-01",
      identifiedAt: "2026-10-01T10:00:00Z",
    });
    const { rows } = await loadBankTaxRows();
    expect(valueOf(rows, "BIC")).toBe("Nicht veröffentlicht");
  });

  test("a draft saved before BANK-02 (no identification stored) shows the bank derived from the IBAN", async () => {
    draftWith("DE89370400440532013000");
    const { rows } = await loadBankTaxRows();
    expect(valueOf(rows, "Bank")).toMatch(/\S/);
    expect(valueOf(rows, "Bank")).not.toBe("–");
  });

  test("a stored identification that does not describe the IBAN is not shown for it", async () => {
    draftWith("DE02120300000000202051", {
      status: "identified",
      bankCode: "37040044",
      bankName: "Falsche Bank",
      bic: "FALSDEFFXXX",
      directoryVersion: "2020-01-01",
      identifiedAt: "2026-10-01T10:00:00Z",
    });
    const { rows, draft } = await loadBankTaxRows();
    expect(valueOf(rows, "Bank")).not.toBe("Falsche Bank");
    expect(JSON.stringify(draft)).not.toContain("FALSDEFF");
  });

  test("an unknown German bank and a foreign IBAN are stated as such, nothing is invented", async () => {
    draftWith("DE37999999990123456789");
    const german = (await loadBankTaxRows()).rows;
    expect(valueOf(german, "Bank")).toBe("Bank nicht automatisch erkannt");
    expect(valueOf(german, "BIC")).toBe("–");
    draftWith("GB29NWBK60161331926819");
    expect(valueOf((await loadBankTaxRows()).rows, "Bank")).toBe("Nicht ermittelt (nur für deutsche IBANs)");
  });

  test("the Review draft carries fingerprints (hashes only) of the bank information it shows", async () => {
    draftWith("DE89370400440532013000");
    const { draft } = await loadBankTaxRows();
    expect(draft.reviewedBank.accountSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(draft.reviewedBank.bankSha256).toMatch(/^[0-9a-f]{64}$/);
    const serialized = JSON.stringify(draft.reviewedBank);
    expect(serialized).not.toMatch(/Mustermann|DE89|Commerzbank/);
  });

  test("a stored identification and the same facts derived live give the SAME bank fingerprint (so the guard passes after the server derives it)", async () => {
    draftWith("DE89370400440532013000");
    const derived = (await loadBankTaxRows()).draft.reviewedBank;
    const live = identifyBankFromIban("DE89370400440532013000") as { bankName: string; bic: string | null };
    draftWith("DE89370400440532013000", {
      status: "identified",
      bankCode: "37040044",
      bankName: live.bankName,
      bic: live.bic,
      directoryVersion: "2020-01-01",
      identifiedAt: "2026-10-01T10:00:00Z",
    });
    const stored = (await loadBankTaxRows()).draft.reviewedBank;
    expect(stored).toEqual(derived);
  });

  test("a changed IBAN changes the account fingerprint; changed bank facts change the bank fingerprint", async () => {
    draftWith("DE89370400440532013000");
    const first = (await loadBankTaxRows()).draft.reviewedBank;
    draftWith("DE02120300000000202051");
    const otherIban = (await loadBankTaxRows()).draft.reviewedBank;
    expect(otherIban.accountSha256).not.toBe(first.accountSha256);
    expect(otherIban.bankSha256).not.toBe(first.bankSha256);
    draftWith("DE89370400440532013000", {
      status: "identified",
      bankCode: "37040044",
      bankName: "Eine ganz andere Bank",
      bic: null,
      directoryVersion: "2020-01-01",
      identifiedAt: "2026-10-01T10:00:00Z",
    });
    const otherFacts = (await loadBankTaxRows()).draft.reviewedBank;
    expect(otherFacts.accountSha256).toBe(first.accountSha256);
    expect(otherFacts.bankSha256).not.toBe(first.bankSha256);
  });

  test("without a valid IBAN there is no bank row at all", async () => {
    draftWith(null);
    expect((await loadBankTaxRows()).rows.map((row) => row.label)).toEqual([
      "Kontoinhaber",
      "IBAN",
      "Steuer-ID",
      TAX_QUESTION_LABEL,
      "Sozialversicherungsnummer",
    ]);
    draftWith("DE00 not an iban");
    expect((await loadBankTaxRows()).rows.map((row) => row.label)).not.toContain("Bank");
  });
});

describe("loadReviewDraft — Steuer-ID follow-up question", () => {
  async function review(bank: Record<string, unknown>, status = "in_progress") {
    state.status = status;
    loadPersonalDataDraftMock.mockResolvedValue(allNullDraft());
    loadBankDetailsDraftMock.mockResolvedValue(allNullDraft(bank));
    const result = await loadReviewDraft(APPLICANT_ID, RESUME_TOKEN_ID);
    if (!result) throw new Error("expected a review draft");
    return result;
  }
  const answerRow = (draft: Awaited<ReturnType<typeof review>>) =>
    draft.sections.find((section) => section.id === "bank-tax")!.rows.find((row) => row.label === TAX_QUESTION_LABEL)!;

  afterEach(() => {
    state.status = "in_progress";
  });

  test("true is shown as Ja and false as Nein; neither needs attention", async () => {
    const yes = await review({ taxIdProvidedToOtherEmployer: true });
    expect(answerRow(yes).value).toBe("Ja");
    expect(yes.taxQuestionNeedsAttention).toBe(false);
    const no = await review({ taxIdProvidedToOtherEmployer: false });
    expect(answerRow(no).value).toBe("Nein");
    expect(no.taxQuestionNeedsAttention).toBe(false);
  });

  test("an unanswered question (NULL) is shown as a placeholder - never as Nein - and needs attention", async () => {
    const draft = await review({ taxIdProvidedToOtherEmployer: null });
    expect(answerRow(draft).value).toBe("–");
    expect(draft.taxQuestionNeedsAttention).toBe(true);
  });

  test.each(["submitted", "completed", "archived"])(
    "%s applicants with NULL are never flagged and are not reopened",
    async (status) => {
      const draft = await review({ taxIdProvidedToOtherEmployer: null }, status);
      expect(draft.taxQuestionNeedsAttention).toBe(false);
      expect(answerRow(draft).value).toBe("–");
    },
  );
});
