// @vitest-environment jsdom
import { beforeEach, describe, expect, test, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { OperationalOutcomeControls } from "@/components/office/operational-outcome-controls";

const { actionMock, refreshMock } = vi.hoisted(() => ({ actionMock: vi.fn(), refreshMock: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: refreshMock }) }));
vi.mock("@/app/office/(dashboard)/applicants/actions", () => ({ setOperationalOutcomeAction: actionMock }));

const ID = "11111111-1111-1111-1111-111111111111";

beforeEach(() => {
  actionMock.mockReset();
  refreshMock.mockReset();
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
    this.removeAttribute("open");
  };
});

describe("OperationalOutcomeControls", () => {
  test("renders nothing when no action is eligible", () => {
    const { container } = render(
      <OperationalOutcomeControls applicantId={ID} applicantName="Anna" canMarkNichtAngetreten={false} canMarkManuellErledigt={false} />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  test("shows only the eligible action", () => {
    render(<OperationalOutcomeControls applicantId={ID} applicantName="Anna" canMarkNichtAngetreten={false} canMarkManuellErledigt />);
    expect(screen.getByRole("button", { name: /Manuell erledigt/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Nicht angetreten/ })).not.toBeInTheDocument();
  });

  test("never offers a generic Erledigt button", () => {
    render(<OperationalOutcomeControls applicantId={ID} applicantName="Anna" canMarkNichtAngetreten canMarkManuellErledigt variant="detail" />);
    expect(screen.queryByRole("button", { name: /^Erledigt$/ })).not.toBeInTheDocument();
  });

  test("requires confirmation, submits once, then refreshes", async () => {
    let resolve!: (v: { success: true; message: string }) => void;
    actionMock.mockReturnValue(new Promise((r) => (resolve = r)));
    const user = userEvent.setup();
    render(<OperationalOutcomeControls applicantId={ID} applicantName="Anna" canMarkNichtAngetreten canMarkManuellErledigt={false} />);

    await user.click(screen.getByRole("button", { name: /Nicht angetreten/ }));
    expect(actionMock).not.toHaveBeenCalled();
    const confirm = screen.getByRole("button", { name: "Bestätigen" });
    await user.click(confirm);
    await user.click(screen.getByRole("button", { name: "Wird gespeichert…" }));
    expect(actionMock).toHaveBeenCalledTimes(1);
    expect(actionMock).toHaveBeenCalledWith(ID, "nicht_angetreten");

    resolve({ success: true, message: "Als „Nicht angetreten“ markiert." });
    await waitFor(() => expect(refreshMock).toHaveBeenCalledTimes(1));
  });

  test("shows the error and keeps the dialog open on failure", async () => {
    actionMock.mockResolvedValue({ success: false, error: "Ein Export läuft oder ist noch ungeklärt." });
    const user = userEvent.setup();
    render(<OperationalOutcomeControls applicantId={ID} applicantName="Anna" canMarkNichtAngetreten={false} canMarkManuellErledigt />);
    await user.click(screen.getByRole("button", { name: /Manuell erledigt/ }));
    await user.click(screen.getByRole("button", { name: "Bestätigen" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Export läuft");
    expect(refreshMock).not.toHaveBeenCalled();
  });
});
