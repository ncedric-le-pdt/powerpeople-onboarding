// @vitest-environment jsdom
import { beforeEach, describe, expect, test, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ResolveRetentionReviewButton } from "@/components/office/resolve-retention-review-button";

const { actionMock, refreshMock } = vi.hoisted(() => ({ actionMock: vi.fn(), refreshMock: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: refreshMock }) }));
vi.mock("@/app/office/(dashboard)/archive/actions", () => ({ resolveRetentionReviewAction: actionMock }));

const ID = "11111111-1111-1111-1111-111111111111";

beforeEach(() => {
  actionMock.mockReset();
  refreshMock.mockReset();
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute("open");
  };
});

const open = async (user: ReturnType<typeof userEvent.setup>) => {
  render(<ResolveRetentionReviewButton applicantId={ID} applicantName="Anna Muster" />);
  await user.click(screen.getByRole("button", { name: "Prüfung für Anna Muster abschließen" }));
};

describe("ResolveRetentionReviewButton", () => {
  test("states that the person stays in Archiv and that this is no release for deletion", async () => {
    const user = userEvent.setup();
    await open(user);
    expect(screen.getByText(/bleibt in der Aufbewahrung/)).toBeInTheDocument();
    expect(screen.getByText(/keine Freigabe zur Löschung/)).toBeInTheDocument();
  });

  test("requires a note before anything is sent", async () => {
    const user = userEvent.setup();
    await open(user);
    await user.click(screen.getAllByRole("button", { name: "Prüfung abschließen" }).at(-1)!);
    expect(await screen.findByRole("alert")).toHaveTextContent("Begründung");
    expect(actionMock).not.toHaveBeenCalled();
  });

  test("sends the note once and refreshes on success", async () => {
    actionMock.mockResolvedValue({ success: true, message: "ok" });
    const user = userEvent.setup();
    await open(user);
    await user.type(screen.getByLabelText(/Begründung/), "Dokument nicht mehr nötig");
    await user.click(screen.getAllByRole("button", { name: "Prüfung abschließen" }).at(-1)!);
    await waitFor(() => expect(refreshMock).toHaveBeenCalledTimes(1));
    expect(actionMock).toHaveBeenCalledTimes(1);
    expect(actionMock).toHaveBeenCalledWith(ID, "Dokument nicht mehr nötig");
  });

  test("shows the server error and does not refresh", async () => {
    actionMock.mockResolvedValue({ success: false, error: "Keine offene Prüfung mehr." });
    const user = userEvent.setup();
    await open(user);
    await user.type(screen.getByLabelText(/Begründung/), "x");
    await user.click(screen.getAllByRole("button", { name: "Prüfung abschließen" }).at(-1)!);
    expect(await screen.findByRole("alert")).toHaveTextContent("Keine offene Prüfung");
    expect(refreshMock).not.toHaveBeenCalled();
  });

  test("a double click sends one request", async () => {
    let finish: (value: { success: true; message: string }) => void = () => {};
    actionMock.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const user = userEvent.setup();
    await open(user);
    await user.type(screen.getByLabelText(/Begründung/), "x");
    const confirm = screen.getAllByRole("button", { name: "Prüfung abschließen" }).at(-1)!;
    await user.click(confirm);
    await user.click(screen.getByRole("button", { name: "Wird gespeichert…" }));
    expect(actionMock).toHaveBeenCalledTimes(1);
    finish({ success: true, message: "ok" });
    await waitFor(() => expect(refreshMock).toHaveBeenCalledTimes(1));
  });
});
