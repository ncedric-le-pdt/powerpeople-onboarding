// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { BatchExportButton } from "@/components/office/batch-export-button";

const APPLICANT_ID_1 = "11111111-1111-1111-1111-111111111111";
const APPLICANT_ID_2 = "22222222-2222-2222-2222-222222222222";

const fetchMock = vi.fn();
const createObjectUrlMock = vi.fn(() => "blob:mock-url");
const revokeObjectUrlMock = vi.fn();

function zipResponse(filename: string): Response {
  return {
    ok: true,
    headers: new Headers({ "Content-Disposition": `attachment; filename="ascii.zip"; filename*=UTF-8''${encodeURIComponent(filename)}` }),
    blob: async () => new Blob(["zip-bytes"], { type: "application/zip" }),
  } as unknown as Response;
}

function errorResponse(status: number, message: string): Response {
  return {
    ok: false,
    status,
    headers: new Headers(),
    json: async () => ({ error: message }),
  } as unknown as Response;
}

describe("BatchExportButton", () => {
  beforeEach(() => {
    fetchMock.mockReset();
    createObjectUrlMock.mockClear();
    revokeObjectUrlMock.mockClear();
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("URL", { ...URL, createObjectURL: createObjectUrlMock, revokeObjectURL: revokeObjectUrlMock });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test("is disabled and shows a zero count when nothing is selected", () => {
    render(<BatchExportButton selectedApplicantIds={[]} />);
    expect(screen.getByRole("button", { name: "Dokumente von 0 Bewerbern herunterladen" })).toBeDisabled();
  });

  test("shows the selected count in the label", () => {
    render(<BatchExportButton selectedApplicantIds={[APPLICANT_ID_1, APPLICANT_ID_2]} />);
    expect(screen.getByRole("button", { name: "Dokumente von 2 Bewerbern herunterladen" })).toBeEnabled();
  });

  test("uses the singular form for exactly one selected applicant", () => {
    render(<BatchExportButton selectedApplicantIds={[APPLICANT_ID_1]} />);
    expect(screen.getByRole("button", { name: "Dokumente von 1 Bewerber herunterladen" })).toBeEnabled();
  });

  test("clicking POSTs the selected ids to the batch export route and triggers a download", async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValue(zipResponse("PowerPeople_Export_2026-08-16_1430.zip"));
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    render(<BatchExportButton selectedApplicantIds={[APPLICANT_ID_1, APPLICANT_ID_2]} />);
    await user.click(screen.getByRole("button", { name: "Dokumente von 2 Bewerbern herunterladen" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith("/office/applicants/batch-export", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ applicantIds: [APPLICANT_ID_1, APPLICANT_ID_2] }),
      }),
    );
    expect(createObjectUrlMock).toHaveBeenCalled();
    expect(clickSpy).toHaveBeenCalled();
    expect(revokeObjectUrlMock).toHaveBeenCalledWith("blob:mock-url");

    clickSpy.mockRestore();
  });

  test("shows a loading label while the download is in flight", async () => {
    const user = userEvent.setup();
    let resolveFetch!: (value: Response) => void;
    fetchMock.mockReturnValue(new Promise<Response>((resolve) => { resolveFetch = resolve; }));

    render(<BatchExportButton selectedApplicantIds={[APPLICANT_ID_1]} />);
    await user.click(screen.getByRole("button", { name: "Dokumente von 1 Bewerber herunterladen" }));

    expect(screen.getByRole("button", { name: "Dokumente werden heruntergeladen…" })).toBeDisabled();

    resolveFetch(zipResponse("x.zip"));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Dokumente von 1 Bewerber herunterladen" })).not.toBeDisabled(),
    );
  });

  test("a stale-selection error response shows the server's own message", async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValue(
      errorResponse(422, "Die Auswahl enthält Bewerber:innen, die nicht mehr exportbereit sind."),
    );

    render(<BatchExportButton selectedApplicantIds={[APPLICANT_ID_1]} />);
    await user.click(screen.getByRole("button", { name: "Dokumente von 1 Bewerber herunterladen" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("nicht mehr exportbereit");
    expect(createObjectUrlMock).not.toHaveBeenCalled();
  });

  test("a network failure (fetch throws) shows a generic error, never an unhandled exception", async () => {
    const user = userEvent.setup();
    fetchMock.mockRejectedValue(new Error("network down"));

    render(<BatchExportButton selectedApplicantIds={[APPLICANT_ID_1]} />);
    await user.click(screen.getByRole("button", { name: "Dokumente von 1 Bewerber herunterladen" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Der Export konnte nicht erstellt werden. Bitte versuchen Sie es erneut.",
    );
  });
});
