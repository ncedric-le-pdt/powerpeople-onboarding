// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ExportActions } from "@/components/office/export-actions";

const APPLICANT_ID = "77777777-7777-7777-7777-777777777777";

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

describe("ExportActions", () => {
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

  test("renders nothing unless status is export_ready", () => {
    const { container } = render(<ExportActions applicantId={APPLICANT_ID} status="supplied" />);
    expect(container).toBeEmptyDOMElement();
  });

  test("renders nothing when status is null (no workflow yet)", () => {
    const { container } = render(<ExportActions applicantId={APPLICANT_ID} status={null} />);
    expect(container).toBeEmptyDOMElement();
  });

  test("renders nothing once status is exported — the export flow is one-way in the UI", () => {
    const { container } = render(<ExportActions applicantId={APPLICANT_ID} status="exported" />);
    expect(container).toBeEmptyDOMElement();
  });

  test("export_ready renders exactly the Exportieren button", () => {
    render(<ExportActions applicantId={APPLICANT_ID} status="export_ready" />);
    expect(screen.getByRole("button", { name: "Exportieren" })).toBeInTheDocument();
  });

  test("clicking Exportieren POSTs to the export route and triggers a download", async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValue(zipResponse("Anna_Muster_2026-08-15_Export.zip"));
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    render(<ExportActions applicantId={APPLICANT_ID} status="export_ready" />);
    await user.click(screen.getByRole("button", { name: "Exportieren" }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(`/office/applicants/${APPLICANT_ID}/export`, { method: "POST" }));
    expect(createObjectUrlMock).toHaveBeenCalled();
    expect(clickSpy).toHaveBeenCalled();
    expect(revokeObjectUrlMock).toHaveBeenCalledWith("blob:mock-url");

    clickSpy.mockRestore();
  });

  test("shows a loading label while the export is in flight", async () => {
    const user = userEvent.setup();
    let resolveFetch!: (value: Response) => void;
    fetchMock.mockReturnValue(new Promise<Response>((resolve) => { resolveFetch = resolve; }));

    render(<ExportActions applicantId={APPLICANT_ID} status="export_ready" />);
    await user.click(screen.getByRole("button", { name: "Exportieren" }));

    expect(screen.getByRole("button", { name: "Export wird erstellt…" })).toBeDisabled();

    resolveFetch(zipResponse("x.zip"));
    await waitFor(() => expect(screen.getByRole("button", { name: "Exportieren" })).not.toBeDisabled());
  });

  test("a 422 (not export-ready) error response shows the server's own message", async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValue(errorResponse(422, "Dieser Bewerber ist nicht mehr exportbereit. Bitte laden Sie die Seite neu."));

    render(<ExportActions applicantId={APPLICANT_ID} status="export_ready" />);
    await user.click(screen.getByRole("button", { name: "Exportieren" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("nicht mehr exportbereit");
    expect(createObjectUrlMock).not.toHaveBeenCalled();
  });

  test("a network failure (fetch throws) shows a generic error, never an unhandled exception", async () => {
    const user = userEvent.setup();
    fetchMock.mockRejectedValue(new Error("network down"));

    render(<ExportActions applicantId={APPLICANT_ID} status="export_ready" />);
    await user.click(screen.getByRole("button", { name: "Exportieren" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Der Export konnte nicht erstellt werden. Bitte versuchen Sie es erneut.",
    );
  });

  test("a non-JSON 500 response falls back to the generic error message", async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValue({
      ok: false,
      status: 500,
      headers: new Headers(),
      json: async () => {
        throw new Error("not JSON");
      },
    } as unknown as Response);

    render(<ExportActions applicantId={APPLICANT_ID} status="export_ready" />);
    await user.click(screen.getByRole("button", { name: "Exportieren" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Der Export konnte nicht erstellt werden. Bitte versuchen Sie es erneut.",
    );
  });

  test("a successful export clears any earlier error", async () => {
    const user = userEvent.setup();
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    fetchMock.mockResolvedValueOnce(errorResponse(422, "Dieser Bewerber ist nicht mehr exportbereit."));
    fetchMock.mockResolvedValueOnce(zipResponse("x.zip"));

    render(<ExportActions applicantId={APPLICANT_ID} status="export_ready" />);
    await user.click(screen.getByRole("button", { name: "Exportieren" }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Exportieren" }));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());

    clickSpy.mockRestore();
  });
});
