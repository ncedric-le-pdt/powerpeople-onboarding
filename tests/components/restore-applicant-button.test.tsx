// @vitest-environment jsdom
import { beforeEach, describe, expect, test, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { RestoreApplicantButton } from "@/components/office/restore-applicant-button";

const { actionMock, refreshMock } = vi.hoisted(() => ({ actionMock: vi.fn(), refreshMock: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: refreshMock }) }));
vi.mock("@/app/office/(dashboard)/archive/actions", () => ({ restoreApplicantAction: actionMock }));

const ID = "11111111-1111-1111-1111-111111111111";

beforeEach(() => {
  actionMock.mockReset();
  refreshMock.mockReset();
});

describe("RestoreApplicantButton", () => {
  test("asks for confirmation first, submits once, then refreshes", async () => {
    let resolve!: (v: { success: true; message: string }) => void;
    actionMock.mockReturnValue(new Promise((r) => (resolve = r)));
    const user = userEvent.setup();
    render(<RestoreApplicantButton applicantId={ID} applicantName="Anna Muster" />);

    await user.click(screen.getByRole("button", { name: "Anna Muster wiederherstellen" }));
    expect(actionMock).not.toHaveBeenCalled();
    expect(screen.getByText(/kein Export gestartet/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Wiederherstellen" }));
    await user.click(screen.getByRole("button", { name: "Wird wiederhergestellt…" }));
    expect(actionMock).toHaveBeenCalledTimes(1);
    expect(actionMock).toHaveBeenCalledWith(ID);

    resolve({ success: true, message: "ok" });
    await waitFor(() => expect(refreshMock).toHaveBeenCalledTimes(1));
  });

  test("shows the error and does not refresh when restoring fails", async () => {
    actionMock.mockResolvedValue({ success: false, error: "Die Wiederherstellung ist fehlgeschlagen." });
    const user = userEvent.setup();
    render(<RestoreApplicantButton applicantId={ID} applicantName="Anna Muster" variant="detail" />);
    await user.click(screen.getByRole("button", { name: "Wiederherstellen" }));
    await user.click(screen.getAllByRole("button", { name: "Wiederherstellen" }).at(-1)!);
    expect(await screen.findByRole("alert")).toHaveTextContent("fehlgeschlagen");
    expect(refreshMock).not.toHaveBeenCalled();
  });
});
