// @vitest-environment jsdom
import { beforeEach, describe, expect, test, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DocumentNotRequiredButton } from "@/components/office/document-not-required-button";

const { notRequiredMock, refreshMock } = vi.hoisted(() => ({ notRequiredMock: vi.fn(), refreshMock: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: refreshMock }) }));
vi.mock("@/app/office/(dashboard)/applicants/[applicantId]/actions", () => ({
  markDocumentNotRequiredAction: notRequiredMock,
}));

beforeEach(() => {
  notRequiredMock.mockReset();
  refreshMock.mockReset();
});

async function openConfirmation() {
  const user = userEvent.setup();
  render(<DocumentNotRequiredButton applicantId="a1" requirementId="r1" documentLabel="Arbeitserlaubnis" />);
  await user.click(screen.getByRole("button", { name: "Arbeitserlaubnis als nicht erforderlich markieren" }));
  return user;
}

describe("DocumentNotRequiredButton confirmation", () => {
  test("nothing is saved until the confirmation is opened and confirmed", async () => {
    await openConfirmation();
    expect(notRequiredMock).not.toHaveBeenCalled();
  });

  test("the explanation is a prominent warning panel (amber, high contrast), grouped with its buttons and labelled for assistive tech", async () => {
    await openConfirmation();

    const panel = screen.getByTestId("not-required-confirmation");
    expect(panel).toHaveAttribute("role", "group");
    expect(panel).toHaveAccessibleName("Arbeitserlaubnis: Nicht erforderlich bestätigen");
    expect(panel.className).toMatch(/bg-amber-50/);
    expect(panel.className).toMatch(/text-amber-950/);
    expect(panel.className).toMatch(/border-amber-300/);
    expect(panel).toHaveTextContent("Keine Erinnerungen mehr für dieses Dokument?");
    expect(panel).toHaveTextContent("Das Dokument selbst wird nicht verändert.");
    // the muted grey that was easy to overlook is gone
    expect(panel.querySelector(".text-brand-muted")).toBeNull();
    // decorative icon is hidden from assistive tech
    expect(panel.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
  });

  test("Bestätigen and Abbrechen are real, separately styled buttons (confirm is the filled one) and wrap on narrow screens", async () => {
    await openConfirmation();

    const confirm = screen.getByRole("button", { name: "Bestätigen" });
    const cancel = screen.getByRole("button", { name: "Abbrechen" });
    expect(confirm.className).toMatch(/bg-amber-900/);
    expect(confirm.className).toMatch(/text-white/);
    expect(cancel.className).toMatch(/border-amber-400/);
    expect(confirm.parentElement?.className).toMatch(/flex-wrap/);
    expect(screen.getByTestId("not-required-confirmation").className).toMatch(/w-full/);
    expect(screen.getByTestId("not-required-confirmation").className).toMatch(/max-w-md/);
  });

  test("Abbrechen closes the confirmation without saving", async () => {
    const user = await openConfirmation();
    await user.click(screen.getByRole("button", { name: "Abbrechen" }));

    expect(notRequiredMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId("not-required-confirmation")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Arbeitserlaubnis als nicht erforderlich markieren" })).toBeInTheDocument();
  });

  test("Bestätigen saves exactly this requirement once and refreshes", async () => {
    notRequiredMock.mockResolvedValue({ success: true });
    const user = await openConfirmation();
    await user.click(screen.getByRole("button", { name: "Bestätigen" }));

    await waitFor(() => expect(refreshMock).toHaveBeenCalled());
    expect(notRequiredMock).toHaveBeenCalledTimes(1);
    expect(notRequiredMock).toHaveBeenCalledWith("a1", "r1");
  });

  test("a failure is shown as a visible alert inside the panel and the confirmation stays open", async () => {
    notRequiredMock.mockResolvedValue({ success: false, error: "Dieses Dokument wurde nicht gefunden." });
    const user = await openConfirmation();
    await user.click(screen.getByRole("button", { name: "Bestätigen" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("nicht gefunden");
    expect(alert.className).toMatch(/text-red-800/);
    expect(screen.getByTestId("not-required-confirmation")).toContainElement(alert);
    expect(refreshMock).not.toHaveBeenCalled();
  });
});
