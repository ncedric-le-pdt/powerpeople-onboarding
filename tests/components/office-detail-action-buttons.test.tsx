// @vitest-environment jsdom
import { beforeEach, describe, expect, test, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { NotAttendedButton } from "@/components/office/not-attended-button";
import { DocumentNotRequiredButton } from "@/components/office/document-not-required-button";

const { notAttendedMock, notRequiredMock, refreshMock } = vi.hoisted(() => ({
  notAttendedMock: vi.fn(),
  notRequiredMock: vi.fn(),
  refreshMock: vi.fn(),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: refreshMock }) }));
vi.mock("@/app/office/(dashboard)/applicants/actions", () => ({ markNotAttendedAction: notAttendedMock }));
vi.mock("@/app/office/(dashboard)/applicants/[applicantId]/actions", () => ({
  markDocumentNotRequiredAction: notRequiredMock,
}));

const ID = "11111111-1111-1111-1111-111111111111";

beforeEach(() => {
  notAttendedMock.mockReset();
  notRequiredMock.mockReset();
  refreshMock.mockReset();
});

describe("Nicht angetreten button", () => {
  test("detail-page variant is a full-size button with its own colour, not the pink text link", () => {
    render(<NotAttendedButton applicantId={ID} applicantName="Anna Muster" variant="prominent" />);
    const button = screen.getByRole("button", { name: "Anna Muster als nicht angetreten markieren" });
    expect(button).toHaveTextContent("Nicht angetreten");
    expect(button.className).toContain("px-6");
    expect(button.className).toContain("py-3");
    expect(button.className).toContain("bg-brand-charcoal");
    expect(button.className).not.toContain("text-brand-pink");
  });

  test("the list-row variant keeps its compact link look", () => {
    render(<NotAttendedButton applicantId={ID} applicantName="Anna Muster" />);
    const button = screen.getByRole("button", { name: "Anna Muster als nicht angetreten markieren" });
    expect(button.className).toContain("text-xs");
    expect(button.className).toContain("text-brand-pink");
  });

  test("confirmation and status change are unchanged", async () => {
    notAttendedMock.mockResolvedValue({ success: true });
    const user = userEvent.setup();
    render(<NotAttendedButton applicantId={ID} applicantName="Anna Muster" variant="prominent" />);

    await user.click(screen.getByRole("button", { name: /als nicht angetreten markieren/ }));
    expect(notAttendedMock).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Bestätigen" }));

    await waitFor(() => expect(refreshMock).toHaveBeenCalled());
    expect(notAttendedMock).toHaveBeenCalledWith(ID);
  });
});

describe("Nicht erforderlich button", () => {
  test("is muted, not the red/pink action colour", () => {
    render(<DocumentNotRequiredButton applicantId={ID} requirementId="req-1" />);
    const button = screen.getByRole("button", { name: "Nicht erforderlich" });
    expect(button.className).toContain("text-brand-muted");
    expect(button.className).not.toContain("brand-pink");
    expect(button.className).not.toContain("red");
  });

  test("still confirms before marking and passes the same ids", async () => {
    notRequiredMock.mockResolvedValue({ success: true });
    const user = userEvent.setup();
    render(<DocumentNotRequiredButton applicantId={ID} requirementId="req-1" />);

    await user.click(screen.getByRole("button", { name: "Nicht erforderlich" }));
    expect(notRequiredMock).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Bestätigen" }));

    await waitFor(() => expect(notRequiredMock).toHaveBeenCalledWith(ID, "req-1"));
  });
});
