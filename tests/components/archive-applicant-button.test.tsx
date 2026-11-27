// @vitest-environment jsdom
import { beforeEach, describe, expect, test, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ArchiveApplicantButton } from "@/components/office/archive-applicant-button";

const { actionMock, reloadMock } = vi.hoisted(() => ({ actionMock: vi.fn(), reloadMock: vi.fn() }));
vi.mock("@/components/staff-edit/reload", () => ({ reloadPage: reloadMock }));

const ID = "11111111-1111-1111-1111-111111111111";

beforeEach(() => {
  actionMock.mockReset();
  reloadMock.mockReset();
  // jsdom lacks the <dialog> modal API
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute("open");
  };
});

describe("ArchiveApplicantButton", () => {
  test("requires a reason before anything is sent", async () => {
    const user = userEvent.setup();
    render(<ArchiveApplicantButton applicantId={ID} applicantName="Anna Muster" action={actionMock} />);
    await user.click(screen.getByRole("button", { name: "Anna Muster archivieren" }));
    await user.click(screen.getAllByRole("button", { name: "Archivieren" }).at(-1)!);
    expect(await screen.findByRole("alert")).toHaveTextContent("Grund");
    expect(actionMock).not.toHaveBeenCalled();
    expect(reloadMock).not.toHaveBeenCalled();
  });

  test("submits the trimmed-by-server reason once and reloads the page on success", async () => {
    actionMock.mockResolvedValue({ success: true, message: "ok" });
    const user = userEvent.setup();
    render(<ArchiveApplicantButton applicantId={ID} applicantName="Anna Muster" action={actionMock} />);
    await user.click(screen.getByRole("button", { name: "Anna Muster archivieren" }));
    await user.type(screen.getByLabelText(/Grund/), "Doppelt angelegt");
    await user.click(screen.getAllByRole("button", { name: "Archivieren" }).at(-1)!);
    await waitFor(() => expect(reloadMock).toHaveBeenCalledTimes(1));
    expect(actionMock).toHaveBeenCalledTimes(1);
    expect(actionMock).toHaveBeenCalledWith(ID, "Doppelt angelegt");
    // While the reload is under way the archive cannot be started a second time.
    expect(screen.getByRole("button", { name: "Anna Muster archivieren" })).toBeDisabled();
  });

  test("shows the server error and does not reload", async () => {
    actionMock.mockResolvedValue({ success: false, error: "Ein Export läuft." });
    const user = userEvent.setup();
    render(<ArchiveApplicantButton applicantId={ID} applicantName="Anna Muster" action={actionMock} />);
    await user.click(screen.getByRole("button", { name: "Anna Muster archivieren" }));
    await user.type(screen.getByLabelText(/Grund/), "x");
    await user.click(screen.getAllByRole("button", { name: "Archivieren" }).at(-1)!);
    expect(await screen.findByRole("alert")).toHaveTextContent("Export läuft");
    expect(reloadMock).not.toHaveBeenCalled();
  });

  test("a failed request does not reload and can be retried", async () => {
    actionMock.mockRejectedValueOnce(new Error("network"));
    const user = userEvent.setup();
    render(<ArchiveApplicantButton applicantId={ID} applicantName="Anna Muster" action={actionMock} />);
    await user.click(screen.getByRole("button", { name: "Anna Muster archivieren" }));
    await user.type(screen.getByLabelText(/Grund/), "x");
    await user.click(screen.getAllByRole("button", { name: "Archivieren" }).at(-1)!);
    expect(await screen.findByRole("alert")).toHaveTextContent("fehlgeschlagen");
    expect(reloadMock).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Anna Muster archivieren" })).toBeEnabled();
    expect(screen.getAllByRole("button", { name: "Archivieren" }).at(-1)!).toBeEnabled();
  });
});
