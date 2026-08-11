// @vitest-environment jsdom
import type { ComponentProps } from "react";
import { describe, expect, test, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { RejectDocumentDialog } from "@/components/office/reject-document-dialog";

function renderDialog(overrides: Partial<ComponentProps<typeof RejectDocumentDialog>> = {}) {
  const props = {
    documentId: "88888888-8888-8888-8888-888888888888",
    open: true,
    reason: "",
    onReasonChange: vi.fn(),
    onCancel: vi.fn(),
    onSubmit: vi.fn(),
    isSubmitting: false,
    error: null,
    ...overrides,
  };
  render(<RejectDocumentDialog {...props} />);
  return props;
}

describe("RejectDocumentDialog", () => {
  test("has an accessible title and a required, labeled reason field", () => {
    renderDialog();

    expect(screen.getByRole("heading", { name: "Dokument ablehnen" })).toBeInTheDocument();
    const textarea = screen.getByLabelText(/Ablehnungsgrund/);
    expect(textarea).toBeRequired();
  });

  test("typing in the reason field calls onReasonChange, not internal state", async () => {
    const user = userEvent.setup();
    const props = renderDialog();

    await user.type(screen.getByLabelText(/Ablehnungsgrund/), "x");

    expect(props.onReasonChange).toHaveBeenCalled();
  });

  test("the submit button is disabled when the reason is empty or whitespace-only", () => {
    renderDialog({ reason: "   " });
    expect(screen.getByRole("button", { name: "Dokument ablehnen" })).toBeDisabled();
  });

  test("the submit button is enabled once a real reason is present", () => {
    renderDialog({ reason: "Bild ist unscharf" });
    expect(screen.getByRole("button", { name: "Dokument ablehnen" })).toBeEnabled();
  });

  test("submitting the form calls onSubmit", async () => {
    const user = userEvent.setup();
    const props = renderDialog({ reason: "Bild ist unscharf" });

    await user.click(screen.getByRole("button", { name: "Dokument ablehnen" }));

    expect(props.onSubmit).toHaveBeenCalledTimes(1);
  });

  test("clicking Abbrechen calls onCancel", async () => {
    const user = userEvent.setup();
    const props = renderDialog();

    await user.click(screen.getByRole("button", { name: "Abbrechen" }));

    expect(props.onCancel).toHaveBeenCalledTimes(1);
  });

  test("an error is announced via role=alert", () => {
    renderDialog({ error: "Ablehnung fehlgeschlagen." });

    expect(screen.getByRole("alert")).toHaveTextContent("Ablehnung fehlgeschlagen.");
  });

  test("no error is rendered when error is null", () => {
    renderDialog({ error: null });

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  test("while submitting, the reason field and both buttons are disabled", () => {
    renderDialog({ reason: "Bild ist unscharf", isSubmitting: true });

    expect(screen.getByLabelText(/Ablehnungsgrund/)).toBeDisabled();
    expect(screen.getByRole("button", { name: "Abbrechen" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Dokument ablehnen" })).toBeDisabled();
  });
});
