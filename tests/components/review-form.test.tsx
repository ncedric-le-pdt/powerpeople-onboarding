// @vitest-environment jsdom
import { beforeEach, describe, expect, test, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ReviewForm, type ReviewFormDraft, type ReviewFormDocument } from "@/components/onboarding/review-form";
import { submitReviewAction } from "@/app/onboarding/[resumeTokenId]/review/actions";
import {
  createDocumentDownloadUrlAction,
  prepareDocumentUploadAction,
  confirmDocumentUploadAction,
} from "@/app/onboarding/[resumeTokenId]/documents/actions";
import { maskTrailing4 } from "@/lib/utils/masking";
import type { DocumentRequirementRecord } from "@/lib/applicants/document-service";
import { CURRENT_FORM_CATALOG, ONBOARDING_FORM_VERSION } from "@/lib/onboarding/form-catalog";
import { catalogSha256 } from "@/lib/onboarding/form-catalog-hash";
import { FORM_OUTDATED_MESSAGE, REVIEW_OUTDATED_MESSAGE } from "@/lib/onboarding/review-schema";

vi.mock("@/app/onboarding/[resumeTokenId]/review/actions", () => ({
  submitReviewAction: vi.fn(),
}));
vi.mock("@/app/onboarding/[resumeTokenId]/documents/actions", () => ({
  createDocumentDownloadUrlAction: vi.fn(),
  prepareDocumentUploadAction: vi.fn(),
  confirmDocumentUploadAction: vi.fn(),
  confirmDocumentReplacementAction: vi.fn(),
  supersedeDocumentAction: vi.fn(),
}));

process.env.NEXT_PUBLIC_SUPABASE_URL = "http://127.0.0.1:54321";

// The reused DocumentUploadRow uploads via a real XMLHttpRequest — same
// fake as document-upload-row.test.tsx's own, driven manually per test.
class FakeXMLHttpRequest {
  static instances: FakeXMLHttpRequest[] = [];
  status = 200;
  upload: { onprogress: ((event: { lengthComputable: boolean; loaded: number; total: number }) => void) | null } = {
    onprogress: null,
  };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  open() {
    FakeXMLHttpRequest.instances.push(this);
  }
  setRequestHeader() {}
  send() {}
}

async function latestXhr(): Promise<FakeXMLHttpRequest> {
  await waitFor(() => expect(FakeXMLHttpRequest.instances.length).toBeGreaterThan(0));
  return FakeXMLHttpRequest.instances[FakeXMLHttpRequest.instances.length - 1];
}

async function completeUploadSuccessfully() {
  const xhr = await latestXhr();
  xhr.status = 200;
  xhr.onload?.();
}

const refreshMock = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: refreshMock }),
}));

const mockedSubmitAction = vi.mocked(submitReviewAction);
const mockedDownloadAction = vi.mocked(createDocumentDownloadUrlAction);
const mockedPrepareAction = vi.mocked(prepareDocumentUploadAction);
const mockedConfirmAction = vi.mocked(confirmDocumentUploadAction);

beforeEach(() => {
  FakeXMLHttpRequest.instances = [];
  vi.stubGlobal("XMLHttpRequest", FakeXMLHttpRequest);
});

const RESUME_TOKEN_ID = "88888888-8888-4888-8888-888888888888";

// A generic required document type with no catalog definition and no
// skip-choice gate (renders as "Dokument") — identity_document used to
// play this role before it was retired (Ticket P1).
const GENERIC_REQUIRED_TYPE = "future_required_document";

function reviewRequirement(overrides: Partial<DocumentRequirementRecord> = {}): DocumentRequirementRecord {
  return {
    id: "req-generic",
    documentType: GENERIC_REQUIRED_TYPE,
    isRequired: true,
    reason: null,
    dueAt: null,
    satisfiedAt: null,
    maxFiles: 2,
    openForPostSubmissionReupload: false,
    ...overrides,
  };
}

function reviewDocument(overrides: Partial<ReviewFormDocument> = {}): ReviewFormDocument {
  return {
    id: "doc-1",
    requirementId: "req-generic",
    documentType: GENERIC_REQUIRED_TYPE,
    originalFilename: "passport.pdf",
    mimeType: "application/pdf",
    fileSize: 1024,
    status: "uploaded",
    uploadedAt: "2026-01-01T10:00:00.000Z",
    verifiedAt: null,
    rejectedAt: null,
    rejectionReason: null,
    ...overrides,
  };
}

const DEFAULT_SECTIONS: ReviewFormDraft["sections"] = [
  {
    id: "personal-data",
    title: "Persönliche Angaben",
    editHref: `/onboarding/${RESUME_TOKEN_ID}/personal-data`,
    rows: [
      { label: "Vorname", value: "Anaïs" },
      { label: "Nachname", value: "Testperson" },
      { label: "Geburtsdatum", value: "15.05.1990" },
      { label: "Staatsangehörigkeit", value: "Deutschland" },
    ],
  },
  {
    id: "address",
    title: "Adresse und Kontakt",
    editHref: `/onboarding/${RESUME_TOKEN_ID}/address`,
    rows: [
      { label: "Straße", value: "Musterstraße" },
      { label: "Stadt", value: "Berlin" },
    ],
  },
  {
    id: "employment",
    title: "Beschäftigungsangaben",
    editHref: `/onboarding/${RESUME_TOKEN_ID}/employment`,
    rows: [{ label: "Aktueller Status", value: "Hauptbeschäftigung" }],
  },
  {
    id: "bank-tax",
    title: "Bank- und Steuerangaben",
    editHref: `/onboarding/${RESUME_TOKEN_ID}/bank-tax`,
    rows: [
      { label: "Kontoinhaber", value: "Max Mustermann" },
      { label: "IBAN", value: maskTrailing4("DE89370400440532013000") },
      { label: "Steuer-ID", value: maskTrailing4(null) },
    ],
  },
  {
    id: "additional-info",
    title: "Weitere Angaben",
    editHref: `/onboarding/${RESUME_TOKEN_ID}/additional-info`,
    rows: [
      { label: "Versicherungsart", value: "Gesetzlich versichert" },
      { label: "Versicherungsstatus", value: "Selbst versichert" },
      { label: "Krankenkasse", value: "AOK" },
    ],
  },
];

function buildDraft(overrides: Partial<ReviewFormDraft> = {}): ReviewFormDraft {
  return {
    applicant: {
      email: "applicant@example.invalid",
      status: "in_progress",
      submittedAt: null,
      completedAt: null,
      ...overrides.applicant,
    },
    sections: overrides.sections ?? DEFAULT_SECTIONS,
    documents: overrides.documents ?? {
      requirements: [reviewRequirement()],
      documents: [],
      completion: { requiredCount: 1, completedRequiredCount: 0, isComplete: false },
    },
    declarations: {
      informationCorrect: false,
      privacyNoticeAcknowledged: false,
      documentAuthenticityConfirmed: false,
      privacyNoticeVersion: null,
      declarationsConfirmedAt: null,
      ...overrides.declarations,
    },
    hasQualifyingDocument: overrides.hasQualifyingDocument ?? false,
    employmentNeedsAttention: overrides.employmentNeedsAttention ?? false,
    bankNeedsAttention: overrides.bankNeedsAttention ?? false,
    taxQuestionNeedsAttention: overrides.taxQuestionNeedsAttention ?? false,
    reviewedBank: overrides.reviewedBank ?? REVIEWED_BANK,
  };
}

// Fingerprints of the bank information the page shows (computed on the server).
const REVIEWED_BANK = { accountSha256: "b".repeat(64), bankSha256: "c".repeat(64) };

// What the Review page computes on the server and hands to the form.
const FORM_CATALOG = { version: ONBOARDING_FORM_VERSION, sha256: catalogSha256(CURRENT_FORM_CATALOG) };

function renderReview(draft: ReviewFormDraft = buildDraft(), formCatalog = FORM_CATALOG) {
  return render(<ReviewForm resumeTokenId={RESUME_TOKEN_ID} draft={draft} formCatalog={formCatalog} />);
}

function pdfFile(name = "nachweis.pdf") {
  return new File(["%PDF-1.4 fake content"], name, { type: "application/pdf" });
}

describe("ReviewForm — section rendering", () => {
  test("all main review sections render from the supplied data", () => {
    renderReview();

    expect(screen.getByRole("heading", { name: "Persönliche Angaben" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Adresse und Kontakt" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Beschäftigungsangaben" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Bank- und Steuerangaben" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Weitere Angaben" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Dokumente" })).toBeInTheDocument();
    expect(screen.getByText("Anaïs")).toBeInTheDocument();
    expect(screen.getByText("Musterstraße")).toBeInTheDocument();
  });

  test("masked IBAN and Tax ID values from the draft display correctly", () => {
    renderReview();

    expect(screen.getByText(maskTrailing4("DE89370400440532013000"))).toBeInTheDocument();
  });

  test("a missing Tax ID displays the '–' placeholder", () => {
    renderReview();

    expect(screen.getByText(maskTrailing4(null))).toBeInTheDocument();
    expect(maskTrailing4(null)).toBe("–");
  });

  test("EU applicants: the additional-info section omits permit rows when the draft has none", () => {
    renderReview();

    expect(screen.queryByText("Gültiger Aufenthaltstitel")).not.toBeInTheDocument();
    expect(screen.queryByText("Gültige Arbeitserlaubnis")).not.toBeInTheDocument();
  });

  test("non-EU applicants: permit rows render when the draft includes them", () => {
    renderReview(
      buildDraft({
        sections: DEFAULT_SECTIONS.map((section) =>
          section.id === "additional-info"
            ? {
                ...section,
                rows: [
                  ...section.rows,
                  { label: "Gültiger Aufenthaltstitel", value: "Ja" },
                  { label: "Gültige Arbeitserlaubnis", value: "Nein" },
                ],
              }
            : section,
        ),
      }),
    );

    expect(screen.getByText("Gültiger Aufenthaltstitel")).toBeInTheDocument();
    expect(screen.getByText("Gültige Arbeitserlaubnis")).toBeInTheDocument();
  });
});

describe("ReviewForm — document summary", () => {
  test("the required-document section renders with the provided completion count, unchanged", () => {
    renderReview(
      buildDraft({
        documents: {
          requirements: [reviewRequirement()],
          documents: [],
          completion: { requiredCount: 4, completedRequiredCount: 2, isComplete: false },
        },
      }),
    );

    expect(screen.getByText("Erforderliche Dokumente")).toBeInTheDocument();
    expect(screen.getByText("2 von 4 erforderlichen Dokumenten hochgeladen.")).toBeInTheDocument();
    // P1-B: the generic hint became an explicit list of what is missing.
    expect(screen.getByText("Noch fehlende Dokumente:")).toBeInTheDocument();
    expect(screen.getByText(/Sie können Ihre Angaben trotzdem jetzt absenden/)).toHaveTextContent(
      "Fehlende Dokumente können Sie später nachreichen – wir melden uns dazu per E-Mail.",
    );
  });

  test("'Zusätzliche Dokumente' never appears — the active catalog has no genuinely optional document type left (Ticket 5.13.1)", () => {
    renderReview(
      buildDraft({
        documents: {
          requirements: [
            reviewRequirement(),
            reviewRequirement({ id: "req-school", documentType: "school_certificate", isRequired: false }),
          ],
          documents: [],
          completion: { requiredCount: 1, completedRequiredCount: 0, isComplete: false },
        },
      }),
    );

    expect(screen.queryByText("Zusätzliche Dokumente")).not.toBeInTheDocument();
  });

  test("a school certificate renders under 'Erforderliche Dokumente', not 'Zusätzliche Dokumente', even before any upload (Ticket 5.13.1)", () => {
    renderReview(
      buildDraft({
        documents: {
          requirements: [
            reviewRequirement(),
            reviewRequirement({ id: "req-school", documentType: "school_certificate", isRequired: false }),
          ],
          documents: [],
          completion: { requiredCount: 1, completedRequiredCount: 0, isComplete: false },
        },
      }),
    );

    const requiredSection = screen.getByText("Erforderliche Dokumente").closest("div")!;
    expect(requiredSection).toHaveTextContent("Schulbescheinigung");
    expect(screen.queryByText("Zusätzliche Dokumente")).not.toBeInTheDocument();
    // Missing upload never blocks — the required count text still only
    // reflects the RPC's own required_count (1), not 2, confirming
    // school_certificate's is_required/completion counting is untouched.
    expect(screen.getByText("0 von 1 erforderlichen Dokumenten hochgeladen.")).toBeInTheDocument();
  });

  test("a school certificate stays under 'Erforderliche Dokumente' after upload, still not 'Zusätzliche Dokumente'", () => {
    renderReview(
      buildDraft({
        documents: {
          requirements: [
            reviewRequirement(),
            reviewRequirement({ id: "req-school", documentType: "school_certificate", isRequired: false }),
          ],
          documents: [reviewDocument({ id: "doc-school", requirementId: "req-school", documentType: "school_certificate", originalFilename: "zeugnis.pdf" })],
          completion: { requiredCount: 1, completedRequiredCount: 0, isComplete: false },
        },
      }),
    );

    const requiredSection = screen.getByText("Erforderliche Dokumente").closest("div")!;
    expect(requiredSection).toContainElement(screen.getByText("Schulbescheinigung"));
    expect(requiredSection).toContainElement(screen.getByText("zeugnis.pdf"));
    expect(screen.queryByText("Zusätzliche Dokumente")).not.toBeInTheDocument();
  });

  test("a university enrollment certificate renders under 'Erforderliche Dokumente', not 'Zusätzliche Dokumente', after upload", () => {
    renderReview(
      buildDraft({
        documents: {
          requirements: [
            reviewRequirement(),
            reviewRequirement({
              id: "req-uni",
              documentType: "university_enrollment_certificate",
              isRequired: false,
            }),
          ],
          documents: [
            reviewDocument({
              id: "doc-uni",
              requirementId: "req-uni",
              documentType: "university_enrollment_certificate",
              originalFilename: "immatrikulation.pdf",
            }),
          ],
          completion: { requiredCount: 1, completedRequiredCount: 0, isComplete: false },
        },
      }),
    );

    const requiredSection = screen.getByText("Erforderliche Dokumente").closest("div")!;
    expect(requiredSection).toContainElement(screen.getByText("Immatrikulationsbescheinigung"));
    expect(screen.queryByText("Zusätzliche Dokumente")).not.toBeInTheDocument();
  });

  test.each([
    ["pending_upload", "Upload ausstehend"],
    ["uploaded", "Hochgeladen"],
    ["verified", "Geprüft"],
    ["rejected", "Abgelehnt"],
  ])("optional document status=%s follows the existing display rule (%s)", (status, label) => {
    renderReview(
      buildDraft({
        documents: {
          requirements: [reviewRequirement()],
          documents: [reviewDocument({ status: status as ReviewFormDocument["status"] })],
          completion: { requiredCount: 1, completedRequiredCount: status === "verified" ? 1 : 0, isComplete: false },
        },
      }),
    );

    expect(screen.getByText(label)).toBeInTheDocument();
  });

  test("a superseded document is absent — the requirement shows 'no document uploaded' instead, still under Erforderliche Dokumente", () => {
    renderReview(
      buildDraft({
        documents: {
          requirements: [
            reviewRequirement(),
            reviewRequirement({ id: "req-school", documentType: "school_certificate", isRequired: false }),
          ],
          documents: [
            reviewDocument({
              id: "doc-school-superseded",
              requirementId: "req-school",
              documentType: "school_certificate",
              status: "superseded",
            }),
          ],
          completion: { requiredCount: 1, completedRequiredCount: 0, isComplete: false },
        },
      }),
    );

    // superseded is excluded from ACTIVE_STATUSES, so the requirement
    // has zero displayable documents — but it's still visually required
    // (Ticket 5.13.1), so it still renders under "Erforderliche
    // Dokumente" with the "no document" placeholder, never under the
    // now-unreachable "Zusätzliche Dokumente".
    const requiredSection = screen.getByText("Erforderliche Dokumente").closest("div")!;
    expect(within(requiredSection).getByText("Schulbescheinigung")).toBeInTheDocument();
    expect(within(requiredSection).getAllByText("Kein Dokument hochgeladen.").length).toBeGreaterThan(0);
    expect(screen.queryByText("Zusätzliche Dokumente")).not.toBeInTheDocument();
  });

  test("a historical student-certificate requirement no longer applicable is absent (never fabricated by ReviewForm)", () => {
    // Simulates the server no longer returning a stale requirement (the
    // applicant's status changed away from school_student) — ReviewForm
    // only ever renders what draft.documents.requirements contains.
    renderReview(
      buildDraft({
        documents: {
          requirements: [reviewRequirement()],
          documents: [],
          completion: { requiredCount: 1, completedRequiredCount: 0, isComplete: false },
        },
      }),
    );

    expect(screen.queryByText("Schulbescheinigung")).not.toBeInTheDocument();
    expect(screen.queryByText("Zusätzliche Dokumente")).not.toBeInTheDocument();
  });

  test("a downloadable document's download button calls the download action", async () => {
    const user = userEvent.setup();
    const fakeTab = { close: vi.fn(), location: { assign: vi.fn() } };
    vi.spyOn(window, "open").mockReturnValue(fakeTab as unknown as Window);
    mockedDownloadAction.mockResolvedValue({
      success: true,
      signedUrl: "https://storage.example.invalid/signed/passport.pdf",
    });
    renderReview(
      buildDraft({
        documents: {
          requirements: [reviewRequirement()],
          documents: [reviewDocument({ status: "uploaded" })],
          completion: { requiredCount: 1, completedRequiredCount: 1, isComplete: true },
        },
      }),
    );

    await user.click(screen.getByRole("button", { name: "Herunterladen" }));

    await waitFor(() =>
      expect(mockedDownloadAction).toHaveBeenCalledWith(RESUME_TOKEN_ID, { documentId: "doc-1" }),
    );
    await waitFor(() =>
      expect(fakeTab.location.assign).toHaveBeenCalledWith(
        "https://storage.example.invalid/signed/passport.pdf",
      ),
    );
  });
});

// Mannheim pilot ticket: a second, in-place chance to upload a document
// the applicant skipped earlier, reusing DocumentUploadRow (and its real
// actions) directly rather than a separate upload backend. Purely
// additive — "Bearbeiten" itself is untouched.
// Ampel status icons: purely decorative (aria-hidden), placed beside
// the existing status text — never a replacement for it.
describe("ReviewForm — Ampel status icons", () => {
  function iconNextTo(text: string): SVGElement {
    const textNode = screen.getByText(text);
    const icon = textNode.parentElement?.querySelector("svg");
    if (!icon) throw new Error(`No icon found next to text "${text}"`);
    return icon;
  }

  test("no document uploaded shows a red icon next to the existing banner text", () => {
    renderReview(
      buildDraft({
        documents: {
          requirements: [reviewRequirement()],
          documents: [],
          completion: { requiredCount: 1, completedRequiredCount: 0, isComplete: false },
        },
      }),
    );

    const icon = iconNextTo("Kein Dokument hochgeladen.");
    expect(icon).toHaveAttribute("aria-hidden", "true");
    expect(icon).toHaveClass("text-red-600");
  });

  test.each([
    ["uploaded", "Hochgeladen", "text-emerald-600"],
    ["verified", "Geprüft", "text-emerald-600"],
    ["rejected", "Abgelehnt", "text-red-600"],
    ["pending_upload", "Upload ausstehend", "text-amber-600"],
  ])("status=%s shows an icon colored %s next to the existing label %s", (status, label, colorClass) => {
    renderReview(
      buildDraft({
        documents: {
          requirements: [reviewRequirement()],
          documents: [reviewDocument({ status: status as ReviewFormDocument["status"] })],
          completion: { requiredCount: 1, completedRequiredCount: 1, isComplete: true },
        },
      }),
    );

    expect(screen.getByText(label)).toBeInTheDocument();
    const icon = iconNextTo(label);
    expect(icon).toHaveAttribute("aria-hidden", "true");
    expect(icon).toHaveClass(colorClass);
  });
});

describe("ReviewForm — Dokumente jetzt hochladen", () => {
  function draftWithTwoRequirements(overrides: Partial<ReviewFormDraft["documents"]> = {}) {
    return buildDraft({
      documents: {
        requirements: [
          reviewRequirement({ id: "req-generic", documentType: GENERIC_REQUIRED_TYPE }),
          reviewRequirement({
            id: "req-infection",
            documentType: "infection_protection_instruction",
            maxFiles: 1,
          }),
        ],
        documents: [],
        completion: { requiredCount: 2, completedRequiredCount: 0, isComplete: false },
        ...overrides,
      },
    });
  }

  test("the action is visible for an in-progress applicant", () => {
    renderReview(draftWithTwoRequirements());

    expect(screen.getByRole("button", { name: "Dokumente jetzt hochladen" })).toBeInTheDocument();
  });

  test("the action is not shown once the applicant's status is read-only", () => {
    renderReview(
      buildDraft({
        applicant: {
          email: "applicant@example.invalid",
          status: "submitted",
          submittedAt: "2026-08-06T12:00:00.000Z",
          completedAt: null,
        },
      }),
    );

    expect(screen.queryByRole("button", { name: "Dokumente jetzt hochladen" })).not.toBeInTheDocument();
  });

  test("existing Bearbeiten still navigates to the full Documents page, unchanged", () => {
    renderReview(draftWithTwoRequirements());

    const editLinks = screen.getAllByRole("link", { name: "Bearbeiten" });
    const documentsEditLink = editLinks.find(
      (link) => link.getAttribute("href") === `/onboarding/${RESUME_TOKEN_ID}/documents`,
    );
    expect(documentsEditLink).toBeDefined();
  });

  test("clicking it reveals upload controls only for missing requirements", async () => {
    const user = userEvent.setup();
    renderReview(
      draftWithTwoRequirements({
        documents: [
          reviewDocument({
            id: "doc-generic",
            requirementId: "req-generic",
            documentType: GENERIC_REQUIRED_TYPE,
            status: "uploaded",
          }),
        ],
      }),
    );

    await user.click(screen.getByRole("button", { name: "Dokumente jetzt hochladen" }));

    // The generic required document already has an active document — no redundant
    // upload control for it.
    expect(screen.queryByLabelText(/^Dokument auswählen$/)).not.toBeInTheDocument();
    // infection_protection_instruction has none yet — its (gated) upload
    // opportunity appears.
    expect(
      screen.getByText("Möchten Sie Infektionsschutzbelehrung jetzt hochladen oder später nachreichen?"),
    ).toBeInTheDocument();
  });

  test("already-uploaded documents never get a redundant upload control, even after revealing", async () => {
    const user = userEvent.setup();
    renderReview(
      draftWithTwoRequirements({
        documents: [
          reviewDocument({
            id: "doc-generic",
            requirementId: "req-generic",
            documentType: GENERIC_REQUIRED_TYPE,
            status: "uploaded",
          }),
          reviewDocument({
            id: "doc-infection",
            requirementId: "req-infection",
            documentType: "infection_protection_instruction",
            status: "uploaded",
            originalFilename: "beleg.pdf",
          }),
        ],
      }),
    );

    await user.click(screen.getByRole("button", { name: "Dokumente jetzt hochladen" }));

    expect(
      screen.getByText("Alle relevanten Dokumente wurden bereits hochgeladen."),
    ).toBeInTheDocument();
    expect(screen.queryByLabelText(/auswählen/)).not.toBeInTheDocument();
  });

  test("a successful upload from Review updates the read-only summary after refresh", async () => {
    const user = userEvent.setup();
    mockedPrepareAction.mockResolvedValue({
      success: true,
      documentId: "new-infection-doc",
      uploadUrl: "https://files.example.test/storage/v1/object/upload/sign/applicant-documents/applicants/x/infection_protection_instruction/new-infection-doc.pdf?token=upload-token",
    });
    mockedConfirmAction.mockResolvedValue({ success: true });
    renderReview(draftWithTwoRequirements());

    await user.click(screen.getByRole("button", { name: "Dokumente jetzt hochladen" }));
    await user.click(screen.getByRole("button", { name: "Jetzt hochladen" }));
    await user.upload(screen.getByLabelText(/Infektionsschutzbelehrung auswählen/), pdfFile());

    await waitFor(() =>
      expect(mockedPrepareAction).toHaveBeenCalledWith(
        RESUME_TOKEN_ID,
        expect.objectContaining({ requirementId: "req-infection" }),
      ),
    );
    await completeUploadSuccessfully();
    await waitFor(() =>
      expect(mockedConfirmAction).toHaveBeenCalledWith(RESUME_TOKEN_ID, { documentId: "new-infection-doc" }),
    );
    // ReviewForm never optimistically mutates draft.documents itself —
    // it relies on the parent Server Component re-fetching fresh props,
    // exactly like the Documents page's own DocumentUploadRow usage.
    await waitFor(() => expect(refreshMock).toHaveBeenCalled());
  });

  test("uploading zero documents from Review still allows continuing to submission", async () => {
    const user = userEvent.setup();
    mockedSubmitAction.mockResolvedValue({ success: true, status: "submitted", submittedAt: null });
    renderReview(draftWithTwoRequirements());

    await user.click(screen.getByRole("button", { name: "Dokumente jetzt hochladen" }));
    // Deliberately upload nothing.
    await user.click(
      screen.getByRole("checkbox", {
        name: "Ich bestätige, dass ich die vorstehenden Angaben selbst gemacht habe und die Angaben vollständig und richtig sind. Eventuelle Änderungen müssen umgehend der power people GmbH mitgeteilt werden.",
      }),
    );
    await user.click(screen.getByRole("checkbox", { name: /Datenschutzerklärung/ }));
    await user.click(screen.getByRole("button", { name: "Angaben verbindlich absenden" }));

    await waitFor(() => expect(mockedSubmitAction).toHaveBeenCalledTimes(1));
  });

  test("the applicant can upload several documents from Review in one visit", async () => {
    const user = userEvent.setup();
    mockedPrepareAction
      .mockResolvedValueOnce({
        success: true,
        documentId: "doc-a",
        uploadUrl: "https://files.example.test/storage/v1/object/upload/sign/applicant-documents/applicants/x/future_required_document/doc-a.pdf?token=token-a",
      })
      .mockResolvedValueOnce({
        success: true,
        documentId: "doc-b",
        uploadUrl: "https://files.example.test/storage/v1/object/upload/sign/applicant-documents/applicants/x/infection_protection_instruction/doc-b.pdf?token=token-b",
      });
    mockedConfirmAction.mockResolvedValue({ success: true });
    renderReview(draftWithTwoRequirements());

    await user.click(screen.getByRole("button", { name: "Dokumente jetzt hochladen" }));

    await user.upload(screen.getByLabelText(/^Dokument auswählen$/), pdfFile("nachweis.pdf"));
    await waitFor(() => expect(mockedPrepareAction).toHaveBeenCalledTimes(1));
    await completeUploadSuccessfully();
    await waitFor(() => expect(mockedConfirmAction).toHaveBeenCalledWith(RESUME_TOKEN_ID, { documentId: "doc-a" }));

    await user.click(screen.getByRole("button", { name: "Jetzt hochladen" }));
    await user.upload(screen.getByLabelText(/Infektionsschutzbelehrung auswählen/), pdfFile("beleg.pdf"));
    await waitFor(() => expect(mockedPrepareAction).toHaveBeenCalledTimes(2));
    await completeUploadSuccessfully();
    await waitFor(() => expect(mockedConfirmAction).toHaveBeenCalledWith(RESUME_TOKEN_ID, { documentId: "doc-b" }));

    expect(refreshMock).toHaveBeenCalled();
  });
});

describe("ReviewForm — declarations", () => {
  test("declaration checkboxes are required to submit", async () => {
    const user = userEvent.setup();
    renderReview();

    await user.click(screen.getByRole("button", { name: "Angaben verbindlich absenden" }));

    expect(
      await screen.findByText("Bitte bestätigen Sie, dass Ihre Angaben vollständig und richtig sind."),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Bitte bestätigen Sie, dass Sie die Datenschutzerklärung gelesen haben."),
    ).toBeInTheDocument();
    expect(mockedSubmitAction).not.toHaveBeenCalled();
  });

  test("the document-authenticity declaration renders only when a qualifying document exists", () => {
    renderReview(buildDraft({ hasQualifyingDocument: true }));

    expect(
      screen.getByRole("checkbox", {
        name: /Ich bestätige, dass die von mir hochgeladenen Dokumente vollständig und unverfälscht sind\./,
      }),
    ).toBeInTheDocument();
  });

  test("the document-authenticity declaration is absent when there is no qualifying document", () => {
    renderReview(buildDraft({ hasQualifyingDocument: false }));

    expect(
      screen.queryByRole("checkbox", {
        name: /Ich bestätige, dass die von mir hochgeladenen Dokumente vollständig und unverfälscht sind\./,
      }),
    ).not.toBeInTheDocument();
  });

  test("document-authenticity declaration is required when a qualifying document exists", async () => {
    const user = userEvent.setup();
    renderReview(buildDraft({ hasQualifyingDocument: true }));

    await user.click(
      screen.getByRole("checkbox", {
        name: "Ich bestätige, dass ich die vorstehenden Angaben selbst gemacht habe und die Angaben vollständig und richtig sind. Eventuelle Änderungen müssen umgehend der power people GmbH mitgeteilt werden.",
      }),
    );
    await user.click(
      screen.getByRole("checkbox", { name: /Datenschutzerklärung/ }),
    );
    await user.click(screen.getByRole("button", { name: "Angaben verbindlich absenden" }));

    expect(
      await screen.findByText("Bitte bestätigen Sie die Echtheit Ihrer hochgeladenen Dokumente."),
    ).toBeInTheDocument();
    expect(mockedSubmitAction).not.toHaveBeenCalled();
  });
});

describe("ReviewForm — Datenschutz document link", () => {
  test("the Datenschutzerklärung link points at the real hosted document, opens in a new tab, and carries safe rel attributes", () => {
    renderReview();

    const link = screen.getByRole("link", { name: "Datenschutzerklärung" });
    expect(link).toHaveAttribute("href", "/legal/datenschutz/2026-09-04-v1/Datenschutz.pdf");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link.getAttribute("rel")).toContain("noopener");
    expect(link.getAttribute("rel")).toContain("noreferrer");
  });

  test("no placeholder warning about the Datenschutz link remains", () => {
    renderReview();

    expect(screen.queryByText(/vorübergehender Platzhalter/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Platzhalter/)).not.toBeInTheDocument();
  });
});

describe("ReviewForm — submission", () => {
  async function checkAllRequiredDeclarations(user: ReturnType<typeof userEvent.setup>) {
    await user.click(
      screen.getByRole("checkbox", {
        name: "Ich bestätige, dass ich die vorstehenden Angaben selbst gemacht habe und die Angaben vollständig und richtig sind. Eventuelle Änderungen müssen umgehend der power people GmbH mitgeteilt werden.",
      }),
    );
    await user.click(screen.getByRole("checkbox", { name: /Datenschutzerklärung/ }));
  }

  test("submit sends the correct payload to the action", async () => {
    const user = userEvent.setup();
    mockedSubmitAction.mockResolvedValue({ success: true, status: "submitted", submittedAt: "2026-08-06T12:00:00.000Z" });
    renderReview();

    await checkAllRequiredDeclarations(user);
    await user.click(screen.getByRole("button", { name: "Angaben verbindlich absenden" }));

    await waitFor(() =>
      expect(mockedSubmitAction).toHaveBeenCalledWith(
        RESUME_TOKEN_ID,
        {
          informationCorrect: true,
          privacyNoticeAcknowledged: true,
          documentAuthenticityConfirmed: false,
        },
        // EIN-01C: the catalog the page was rendered from travels with the submission.
        {
          formVersion: ONBOARDING_FORM_VERSION,
          catalogSha256: FORM_CATALOG.sha256,
          // ... and so do the fingerprints of the bank information it showed.
          reviewedAccountSha256: REVIEWED_BANK.accountSha256,
          reviewedBankSha256: REVIEWED_BANK.bankSha256,
        },
      ),
    );
  });

  test("on success, refreshes to re-load the applicant's real status rather than fabricating it", async () => {
    const user = userEvent.setup();
    mockedSubmitAction.mockResolvedValue({ success: true, status: "submitted", submittedAt: "2026-08-06T12:00:00.000Z" });
    renderReview();

    await checkAllRequiredDeclarations(user);
    await user.click(screen.getByRole("button", { name: "Angaben verbindlich absenden" }));

    await waitFor(() => expect(refreshMock).toHaveBeenCalledTimes(1));
  });

  test("a server error renders with role=alert", async () => {
    const user = userEvent.setup();
    mockedSubmitAction.mockResolvedValue({
      success: false,
      error: "Die Angaben konnten nicht gespeichert werden. Bitte versuchen Sie es erneut.",
    });
    renderReview();

    await checkAllRequiredDeclarations(user);
    await user.click(screen.getByRole("button", { name: "Angaben verbindlich absenden" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "Die Angaben konnten nicht gespeichert werden. Bitte versuchen Sie es erneut.",
    );
  });

  test("the submit button shows a pending label and is disabled while submitting", async () => {
    const user = userEvent.setup();
    let resolveAction!: (value: { success: true; status: "submitted"; submittedAt: string | null }) => void;
    mockedSubmitAction.mockImplementation(
      () => new Promise((resolve) => { resolveAction = resolve; }),
    );
    renderReview();

    await checkAllRequiredDeclarations(user);
    const submitButton = screen.getByRole("button", { name: "Angaben verbindlich absenden" });
    await user.click(submitButton);

    await waitFor(() => expect(screen.getByRole("button", { name: "Wird übermittelt …" })).toBeDisabled());

    resolveAction({ success: true, status: "submitted", submittedAt: null });
    await waitFor(() => expect(refreshMock).toHaveBeenCalled());
  });
});

describe("ReviewForm — submitted/read-only state", () => {
  test("status=submitted hides every editing control and shows the confirmation", () => {
    renderReview(
      buildDraft({
        applicant: {
          email: "applicant@example.invalid",
          status: "submitted",
          submittedAt: "2026-08-06T12:00:00.000Z",
          completedAt: null,
        },
      }),
    );

    expect(
      screen.getByText("Vielen Dank. Ihre Angaben wurden erfolgreich übermittelt."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /absenden/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Bearbeiten" })).not.toBeInTheDocument();
  });

  test.each(["completed", "archived"])(
    "status=%s hides editing controls and shows the in-review notice",
    (status) => {
      renderReview(
        buildDraft({
          applicant: { email: "applicant@example.invalid", status, submittedAt: null, completedAt: null },
        }),
      );

      expect(
        screen.getByText("Ihre Angaben wurden bereits übermittelt und werden derzeit bearbeitet."),
      ).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /absenden/ })).not.toBeInTheDocument();
      expect(screen.queryByRole("link", { name: "Bearbeiten" })).not.toBeInTheDocument();
    },
  );

  test("status=in_progress keeps every editing control visible", () => {
    renderReview();

    expect(screen.getAllByRole("link", { name: "Bearbeiten" }).length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: "Angaben verbindlich absenden" })).toBeInTheDocument();
  });
});

describe("ReviewForm — missing documents / Nachreichung (P1-B)", () => {
  const INFECTION = reviewRequirement({
    id: "req-infection",
    documentType: "infection_protection_instruction",
    isRequired: true,
    maxFiles: 1,
  });
  const PERMIT = reviewRequirement({
    id: "req-permit",
    documentType: "residence_permit",
    isRequired: false,
    maxFiles: 2,
  });

  function missingList(heading: string) {
    return screen.getByText(heading).parentElement!;
  }

  function submittedDraft(overrides: Partial<ReviewFormDraft> = {}) {
    return buildDraft({
      applicant: {
        email: "applicant@example.invalid",
        status: "submitted",
        submittedAt: "2026-08-06T12:00:00.000Z",
        completedAt: null,
      },
      ...overrides,
    });
  }

  test("before submitting, lists every outstanding document (incl. visually required ones) and still allows submission", async () => {
    const user = userEvent.setup();
    mockedSubmitAction.mockResolvedValue({ success: true, status: "submitted", submittedAt: "2026-08-06T12:00:00.000Z" });
    renderReview(
      buildDraft({
        documents: {
          requirements: [INFECTION, PERMIT],
          documents: [],
          completion: { requiredCount: 1, completedRequiredCount: 0, isComplete: false },
        },
      }),
    );

    const list = missingList("Noch fehlende Dokumente:");
    expect(within(list).getByText("Infektionsschutzbelehrung")).toBeInTheDocument();
    expect(within(list).getByText("Aufenthaltstitel")).toBeInTheDocument();

    await user.click(
      screen.getByRole("checkbox", { name: "Ich bestätige, dass ich die vorstehenden Angaben selbst gemacht habe und die Angaben vollständig und richtig sind. Eventuelle Änderungen müssen umgehend der power people GmbH mitgeteilt werden." }),
    );
    await user.click(screen.getByRole("checkbox", { name: /Datenschutzerklärung/ }));
    await user.click(screen.getByRole("button", { name: "Angaben verbindlich absenden" }));

    await waitFor(() => expect(mockedSubmitAction).toHaveBeenCalledTimes(1));
  });

  test("a requirement whose only document is rejected still counts as outstanding", () => {
    renderReview(
      buildDraft({
        documents: {
          requirements: [INFECTION],
          documents: [
            reviewDocument({ requirementId: "req-infection", documentType: "infection_protection_instruction", status: "rejected" }),
          ],
          completion: { requiredCount: 1, completedRequiredCount: 0, isComplete: false },
        },
        hasQualifyingDocument: true,
      }),
    );

    expect(within(missingList("Noch fehlende Dokumente:")).getByText("Infektionsschutzbelehrung")).toBeInTheDocument();
  });

  test("a fully complete in_progress applicant sees no missing-documents notice (unchanged behavior)", () => {
    renderReview(
      buildDraft({
        documents: {
          requirements: [INFECTION],
          documents: [reviewDocument({ requirementId: "req-infection", documentType: "infection_protection_instruction" })],
          completion: { requiredCount: 1, completedRequiredCount: 1, isComplete: true },
        },
        hasQualifyingDocument: true,
      }),
    );

    expect(screen.queryByText("Noch fehlende Dokumente:")).not.toBeInTheDocument();
  });

  test("after submitting with missing documents: thank-you plus the outstanding list, and the email hint when upload is not open yet", () => {
    renderReview(
      submittedDraft({
        documents: {
          requirements: [INFECTION],
          documents: [],
          completion: { requiredCount: 1, completedRequiredCount: 0, isComplete: false },
        },
      }),
    );

    expect(screen.getByText("Vielen Dank. Ihre Angaben wurden erfolgreich übermittelt.")).toBeInTheDocument();
    expect(within(missingList("Folgende Dokumente fehlen noch:")).getByText("Infektionsschutzbelehrung")).toBeInTheDocument();
    expect(
      screen.getByText("Sobald wir diese Dokumente benötigen, senden wir Ihnen per E-Mail einen Link zum Hochladen."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Dokumente nachreichen" })).not.toBeInTheDocument();
    // The submitted form itself stays locked.
    expect(screen.queryByRole("button", { name: /absenden/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Bearbeiten" })).not.toBeInTheDocument();
  });

  test("after submitting, an outstanding document that is open for Nachreichung links to the Documents step", () => {
    renderReview(
      submittedDraft({
        documents: {
          requirements: [{ ...INFECTION, openForPostSubmissionReupload: true }],
          documents: [],
          completion: { requiredCount: 1, completedRequiredCount: 0, isComplete: false },
        },
      }),
    );

    expect(screen.getByRole("link", { name: "Dokumente nachreichen" })).toHaveAttribute(
      "href",
      `/onboarding/${RESUME_TOKEN_ID}/documents`,
    );
  });

  test("after submitting with every document supplied: thank-you only, no outstanding notice", () => {
    renderReview(
      submittedDraft({
        documents: {
          requirements: [INFECTION],
          documents: [reviewDocument({ requirementId: "req-infection", documentType: "infection_protection_instruction" })],
          completion: { requiredCount: 1, completedRequiredCount: 1, isComplete: true },
        },
      }),
    );

    expect(screen.getByText("Vielen Dank. Ihre Angaben wurden erfolgreich übermittelt.")).toBeInTheDocument();
    expect(screen.queryByText("Folgende Dokumente fehlen noch:")).not.toBeInTheDocument();
  });
});

describe("ReviewForm — security", () => {
  test("no applicant IDs, resume tokens, or storage paths ever appear in the DOM", () => {
    renderReview(
      buildDraft({
        documents: {
          requirements: [reviewRequirement()],
          documents: [reviewDocument()],
          completion: { requiredCount: 1, completedRequiredCount: 1, isComplete: true },
        },
      }),
    );

    expect(document.body.textContent).not.toMatch(/applicants\//);
    expect(document.body.textContent).not.toMatch(/storagePath/i);
    expect(document.body.textContent).not.toMatch(RESUME_TOKEN_ID);
  });
});

describe("ReviewForm — Beschäftigung needs attention (T2)", () => {
  test("in progress + incomplete employment: notice with a link back, and Absenden is disabled", async () => {
    const user = userEvent.setup();
    renderReview(buildDraft({ employmentNeedsAttention: true }));

    const employmentSection = screen
      .getByRole("heading", { name: "Beschäftigungsangaben" })
      .closest("section")!;
    expect(within(employmentSection).getByText("Bitte ergänzen bzw. aktualisieren:")).toBeInTheDocument();
    expect(
      within(employmentSection).getByRole("link", { name: "Beschäftigungsangaben ergänzen" }),
    ).toHaveAttribute("href", `/onboarding/${RESUME_TOKEN_ID}/employment`);

    await user.click(
      screen.getByRole("checkbox", { name: "Ich bestätige, dass ich die vorstehenden Angaben selbst gemacht habe und die Angaben vollständig und richtig sind. Eventuelle Änderungen müssen umgehend der power people GmbH mitgeteilt werden." }),
    );
    await user.click(screen.getByRole("checkbox", { name: /Datenschutzerklärung/ }));

    const submit = screen.getByRole("button", { name: "Angaben verbindlich absenden" });
    expect(submit).toBeDisabled();
    expect(screen.getByText(/Absenden ist erst möglich, wenn Ihre/)).toBeInTheDocument();
    await user.click(submit);
    expect(mockedSubmitAction).not.toHaveBeenCalled();
  });

  test("complete employment: no notice, Absenden enabled", () => {
    renderReview(buildDraft({ employmentNeedsAttention: false }));
    expect(screen.queryByText("Bitte ergänzen bzw. aktualisieren:")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Angaben verbindlich absenden" })).toBeEnabled();
  });

  test.each(["submitted", "completed", "archived"])(
    "%s applicants never see the notice (even if the flag were set)",
    (status) => {
      renderReview(
        buildDraft({
          employmentNeedsAttention: true,
          applicant: { email: "applicant@example.invalid", status, submittedAt: null, completedAt: null },
        }),
      );
      expect(screen.queryByText("Bitte ergänzen bzw. aktualisieren:")).not.toBeInTheDocument();
      expect(screen.queryByRole("link", { name: "Beschäftigungsangaben ergänzen" })).not.toBeInTheDocument();
    },
  );
});

describe("ReviewForm — Bankangaben need attention (BANK-01)", () => {
  async function confirmDeclarations(user: ReturnType<typeof userEvent.setup>) {
    await user.click(
      screen.getByRole("checkbox", { name: "Ich bestätige, dass ich die vorstehenden Angaben selbst gemacht habe und die Angaben vollständig und richtig sind. Eventuelle Änderungen müssen umgehend der power people GmbH mitgeteilt werden." }),
    );
    await user.click(screen.getByRole("checkbox", { name: /Datenschutzerklärung/ }));
  }

  test("in progress + bank details need attention: notice with a link to the bank step, Absenden disabled", async () => {
    const user = userEvent.setup();
    renderReview(buildDraft({ bankNeedsAttention: true }));

    const bankSection = screen.getByRole("heading", { name: "Bank- und Steuerangaben" }).closest("section")!;
    expect(within(bankSection).getByText("Bitte ergänzen:")).toBeInTheDocument();
    expect(within(bankSection).getByRole("link", { name: "Bankangaben ergänzen" })).toHaveAttribute(
      "href",
      `/onboarding/${RESUME_TOKEN_ID}/bank-tax`,
    );

    await confirmDeclarations(user);
    const submit = screen.getByRole("button", { name: "Angaben verbindlich absenden" });
    expect(submit).toBeDisabled();
    await user.click(submit);
    expect(mockedSubmitAction).not.toHaveBeenCalled();
  });

  test("valid bank details: no notice, Absenden enabled", () => {
    renderReview(buildDraft({ bankNeedsAttention: false }));
    expect(screen.queryByText("Bitte ergänzen:")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Angaben verbindlich absenden" })).toBeEnabled();
  });

  test.each(["submitted", "completed", "archived"])("%s applicants never see the notice", (status) => {
    renderReview(
      buildDraft({
        bankNeedsAttention: true,
        applicant: { email: "applicant@example.invalid", status, submittedAt: null, completedAt: null },
      }),
    );
    expect(screen.queryByText("Bitte ergänzen:")).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Bankangaben ergänzen" })).not.toBeInTheDocument();
  });

  test("an authoritative database refusal shows the actionable message with a link to the bank step and refreshes", async () => {
    const user = userEvent.setup();
    const message =
      "Bitte prüfen Sie zuerst Ihre Bank- und Steuerangaben: Kontoinhaber und eine gültige IBAN sind erforderlich.";
    mockedSubmitAction.mockResolvedValue({ success: false, error: message, code: "bank_details_need_attention" });
    renderReview(buildDraft({ bankNeedsAttention: false }));
    await confirmDeclarations(user);
    await user.click(screen.getByRole("button", { name: "Angaben verbindlich absenden" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(message);
    expect(within(alert).getByRole("link", { name: "Zu den Bankangaben" })).toHaveAttribute(
      "href",
      `/onboarding/${RESUME_TOKEN_ID}/bank-tax`,
    );
    expect(screen.queryByText(/konnten nicht gespeichert werden/)).not.toBeInTheDocument();
    await waitFor(() => expect(refreshMock).toHaveBeenCalledTimes(1));
  });
});

describe("ReviewForm — Steuer-ID follow-up question unanswered", () => {
  async function confirmDeclarations(user: ReturnType<typeof userEvent.setup>) {
    await user.click(
      screen.getByRole("checkbox", { name: "Ich bestätige, dass ich die vorstehenden Angaben selbst gemacht habe und die Angaben vollständig und richtig sind. Eventuelle Änderungen müssen umgehend der power people GmbH mitgeteilt werden." }),
    );
    await user.click(screen.getByRole("checkbox", { name: /Datenschutzerklärung/ }));
  }

  test("unanswered: notice with a link to the bank/tax step, Absenden disabled and nothing sent", async () => {
    const user = userEvent.setup();
    renderReview(buildDraft({ taxQuestionNeedsAttention: true }));

    const bankSection = screen.getByRole("heading", { name: "Bank- und Steuerangaben" }).closest("section")!;
    expect(within(bankSection).getByText("Bitte ergänzen:")).toBeInTheDocument();
    expect(within(bankSection).getByRole("link", { name: "Steuerangaben ergänzen" })).toHaveAttribute(
      "href",
      `/onboarding/${RESUME_TOKEN_ID}/bank-tax`,
    );

    await confirmDeclarations(user);
    const submit = screen.getByRole("button", { name: "Angaben verbindlich absenden" });
    expect(submit).toBeDisabled();
    await user.click(submit);
    expect(mockedSubmitAction).not.toHaveBeenCalled();
  });

  test("answered: no notice, Absenden enabled", () => {
    renderReview(buildDraft({ taxQuestionNeedsAttention: false }));
    expect(screen.queryByRole("link", { name: "Steuerangaben ergänzen" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Angaben verbindlich absenden" })).toBeEnabled();
  });

  test.each(["submitted", "completed", "archived"])("%s applicants never see the notice", (status) => {
    renderReview(
      buildDraft({
        taxQuestionNeedsAttention: true,
        applicant: { email: "applicant@example.invalid", status, submittedAt: null, completedAt: null },
      }),
    );
    expect(screen.queryByRole("link", { name: "Steuerangaben ergänzen" })).not.toBeInTheDocument();
  });

  test("an authoritative database refusal shows the message with a link to the step and refreshes", async () => {
    const user = userEvent.setup();
    const message =
      "Bitte beantworten Sie zuerst in den Bank- und Steuerangaben, ob Sie Ihre Steuer-ID bei einem anderen Arbeitgeber abgegeben haben.";
    mockedSubmitAction.mockResolvedValue({ success: false, error: message, code: "tax_question_need_attention" });
    renderReview(buildDraft({ taxQuestionNeedsAttention: false }));
    await confirmDeclarations(user);
    await user.click(screen.getByRole("button", { name: "Angaben verbindlich absenden" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(message);
    expect(within(alert).getByRole("link", { name: "Zu den Steuerangaben" })).toHaveAttribute(
      "href",
      `/onboarding/${RESUME_TOKEN_ID}/bank-tax`,
    );
    await waitFor(() => expect(refreshMock).toHaveBeenCalledTimes(1));
  });
});

describe("ReviewForm — authoritative employment refusal (T6)", () => {
  async function submitStaleReview() {
    const user = userEvent.setup();
    // The page loaded as submittable (employmentNeedsAttention: false), then
    // the database refuses because the stored answers went stale meanwhile.
    mockedSubmitAction.mockResolvedValue({
      success: false,
      error: "Bitte prüfen und aktualisieren Sie zuerst Ihre Angaben zur Beschäftigung.",
      code: "employment_needs_attention",
    });
    renderReview(buildDraft({ employmentNeedsAttention: false }));
    await user.click(
      screen.getByRole("checkbox", { name: "Ich bestätige, dass ich die vorstehenden Angaben selbst gemacht habe und die Angaben vollständig und richtig sind. Eventuelle Änderungen müssen umgehend der power people GmbH mitgeteilt werden." }),
    );
    await user.click(screen.getByRole("checkbox", { name: /Datenschutzerklärung/ }));
    await user.click(screen.getByRole("button", { name: "Angaben verbindlich absenden" }));
  }

  test("shows the German employment message with a link back to Beschäftigung, not the generic error", async () => {
    await submitStaleReview();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Bitte prüfen und aktualisieren Sie zuerst Ihre Angaben zur Beschäftigung.");
    expect(within(alert).getByRole("link", { name: "Zur Beschäftigung" })).toHaveAttribute(
      "href",
      `/onboarding/${RESUME_TOKEN_ID}/employment`,
    );
    expect(screen.queryByText(/konnten nicht gespeichert werden/)).not.toBeInTheDocument();
  });

  test("refreshes so the server-derived employmentNeedsAttention is recomputed", async () => {
    await submitStaleReview();
    await waitFor(() => expect(refreshMock).toHaveBeenCalledTimes(1));
  });

  test("a later successful submission clears the employment message", async () => {
    await submitStaleReview();
    await screen.findByRole("alert");
    mockedSubmitAction.mockResolvedValue({ success: true, status: "submitted", submittedAt: null });
    await userEvent.setup().click(screen.getByRole("button", { name: "Angaben verbindlich absenden" }));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
  });

  test("other server errors still use the generic message path", async () => {
    const user = userEvent.setup();
    mockedSubmitAction.mockResolvedValue({ success: false, error: "Die Angaben konnten nicht gespeichert werden. Bitte versuchen Sie es erneut." });
    renderReview();
    await user.click(
      screen.getByRole("checkbox", { name: "Ich bestätige, dass ich die vorstehenden Angaben selbst gemacht habe und die Angaben vollständig und richtig sind. Eventuelle Änderungen müssen umgehend der power people GmbH mitgeteilt werden." }),
    );
    await user.click(screen.getByRole("checkbox", { name: /Datenschutzerklärung/ }));
    await user.click(screen.getByRole("button", { name: "Angaben verbindlich absenden" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/konnten nicht gespeichert werden/);
    expect(refreshMock).not.toHaveBeenCalled();
  });
});

describe("ReviewForm — declarations come from the versioned catalog (EIN-01C)", () => {
  test("every presented confirmation shows exactly the catalog wording, in catalog order, without duplicates", () => {
    renderReview(buildDraft({ hasQualifyingDocument: true }));
    const checkboxes = screen.getAllByRole("checkbox");
    expect(checkboxes.map((box) => box.id)).toEqual([
      "informationCorrect",
      "documentAuthenticityConfirmed",
      "privacyNoticeAcknowledged",
    ]);
    for (const declaration of CURRENT_FORM_CATALOG.declarations) {
      const label = document.querySelector(
        `label[for="${declaration.id === "declaration.information_correct" ? "informationCorrect" : declaration.id === "declaration.document_authenticity" ? "documentAuthenticityConfirmed" : "privacyNoticeAcknowledged"}"]`,
      );
      expect(label?.textContent).toBe(declaration.wording_plain);
    }
  });

  test("'Datenschutz' is the heading of the privacy confirmation, not a fourth confirmation", () => {
    renderReview(buildDraft({ hasQualifyingDocument: true }));
    expect(screen.getAllByRole("checkbox")).toHaveLength(3);
    const privacy = CURRENT_FORM_CATALOG.declarations[2];
    const heading = screen.getByRole("heading", { name: privacy.group_heading! });
    expect(heading.closest("section")?.querySelector("#privacyNoticeAcknowledged")).not.toBeNull();
    expect(screen.getByText(privacy.group_help!)).toBeInTheDocument();
  });

  test("the privacy wording links to the document the catalog names, opening in a new tab", () => {
    renderReview();
    const privacy = CURRENT_FORM_CATALOG.declarations[2];
    const link = privacy.wording_segments.find((segment) => "link" in segment) as { link: string; href: string };
    const anchor = screen.getByRole("link", { name: link.link });
    expect(anchor).toHaveAttribute("href", link.href);
    expect(anchor).toHaveAttribute("target", "_blank");
  });

  test("the authenticity confirmation is presented only when a qualifying document exists", () => {
    renderReview(buildDraft({ hasQualifyingDocument: false }));
    expect(screen.queryByLabelText(CURRENT_FORM_CATALOG.declarations[1].wording_plain)).not.toBeInTheDocument();
    expect(screen.getAllByRole("checkbox")).toHaveLength(2);
  });

  test("a refusal because the form changed asks the applicant to reload and shows the message", async () => {
    const user = userEvent.setup();
    mockedSubmitAction.mockResolvedValue({ success: false, error: FORM_OUTDATED_MESSAGE, code: "form_outdated" });
    refreshMock.mockClear();
    renderReview();
    await user.click(document.getElementById("informationCorrect")!);
    await user.click(document.getElementById("privacyNoticeAcknowledged")!);
    await user.click(screen.getByRole("button", { name: "Angaben verbindlich absenden" }));
    expect(await screen.findByText(FORM_OUTDATED_MESSAGE)).toBeInTheDocument();
    expect(refreshMock).toHaveBeenCalled();
  });

  test("a refusal because the bank information changed after the page was rendered asks the applicant to review again", async () => {
    const user = userEvent.setup();
    mockedSubmitAction.mockResolvedValue({ success: false, error: REVIEW_OUTDATED_MESSAGE, code: "review_outdated" });
    refreshMock.mockClear();
    renderReview();
    await user.click(document.getElementById("informationCorrect")!);
    await user.click(document.getElementById("privacyNoticeAcknowledged")!);
    await user.click(screen.getByRole("button", { name: "Angaben verbindlich absenden" }));
    expect(await screen.findByText(REVIEW_OUTDATED_MESSAGE)).toBeInTheDocument();
    expect(refreshMock).toHaveBeenCalled();
  });

  test("the Review page shows the bank facts of the submission (Bank, BIC) next to the IBAN", () => {
    renderReview(
      buildDraft({
        sections: DEFAULT_SECTIONS.map((section) =>
          section.id === "bank-tax"
            ? {
                ...section,
                rows: [
                  ...section.rows.slice(0, 2),
                  { label: "Bank", value: "Commerzbank" },
                  { label: "BIC", value: "COBADEFFXXX" },
                  ...section.rows.slice(2),
                ],
              }
            : section,
        ),
      }),
    );
    expect(screen.getByText("Commerzbank")).toBeInTheDocument();
    expect(screen.getByText("COBADEFFXXX")).toBeInTheDocument();
  });
});
