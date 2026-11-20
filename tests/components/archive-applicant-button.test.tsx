// @vitest-environment jsdom
import { beforeEach, describe, expect, test, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ArchiveApplicantButton } from "@/components/office/archive-applicant-button";

const { actionMock, refreshMock } = vi.hoisted(() => ({ actionMock: vi.fn(), refreshMock: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: refreshMock }) }));
vi.mock("@/app/office/(dashboard)/archive/actions", () => ({ archiveApplicantAction: actionMock }));

const ID = "11111111-1111-1111-1111-111111111111";

beforeEach(() => {
  actionMock.mockReset();
  refreshMock.mockReset();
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
    render(<ArchiveApplicantButton applicantId={ID} applicantName="Anna Muster" />);
    await user.click(screen.getByRole("button", { name: "Anna Muster archivieren" }));
    await user.click(screen.getAllByRole("button", { name: "Archivieren" }).at(-1)!);
    expect(await screen.findByRole("alert")).toHaveTextContent("Grund");
    expect(actionMock).not.toHaveBeenCalled();
  });

  test("submits the trimmed-by-server reason once and refreshes on success", async () => {
    actionMock.mockResolvedValue({ success: true, message: "ok" });
    const user = userEvent.setup();
    render(<ArchiveApplicantButton applicantId={ID} applicantName="Anna Muster" />);
    await user.click(screen.getByRole("button", { name: "Anna Muster archivieren" }));
    await user.type(screen.getByLabelText(/Grund/), "Doppelt angelegt");
    await user.click(screen.getAllByRole("button", { name: "Archivieren" }).at(-1)!);
    await waitFor(() => expect(refreshMock).toHaveBeenCalledTimes(1));
    expect(actionMock).toHaveBeenCalledTimes(1);
    expect(actionMock).toHaveBeenCalledWith(ID, "Doppelt angelegt");
  });

  test("shows the server error and does not refresh", async () => {
    actionMock.mockResolvedValue({ success: false, error: "Ein Export läuft." });
    const user = userEvent.setup();
    render(<ArchiveApplicantButton applicantId={ID} applicantName="Anna Muster" />);
    await user.click(screen.getByRole("button", { name: "Anna Muster archivieren" }));
    await user.type(screen.getByLabelText(/Grund/), "x");
    await user.click(screen.getAllByRole("button", { name: "Archivieren" }).at(-1)!);
    expect(await screen.findByRole("alert")).toHaveTextContent("Export läuft");
    expect(refreshMock).not.toHaveBeenCalled();
  });
});
