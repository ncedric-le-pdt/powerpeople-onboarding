// @vitest-environment jsdom
import { describe, expect, test, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { InformationRequestAnswerForm } from "@/components/information-requests/answer-form";
import type { InformationRequestSubmitResult } from "@/lib/information-requests/public-service";

const TOKEN = "t".repeat(43);

function setup(result: InformationRequestSubmitResult | Promise<InformationRequestSubmitResult> | Error) {
  const action = vi.fn(async () => {
    if (result instanceof Error) throw result;
    return result;
  });
  render(<InformationRequestAnswerForm token={TOKEN} action={action} />);
  return { action, user: userEvent.setup() };
}

describe("InformationRequestAnswerForm", () => {
  test("submits the answer with the link token and confirms with the timestamp", async () => {
    const { action, user } = setup({ outcome: "submitted", answeredAt: "2026-11-05T10:00:00Z" });

    await user.type(screen.getByLabelText(/Ihre Antwort/), "Meine Antwort");
    await user.click(screen.getByRole("button", { name: "Antwort senden" }));

    expect(action).toHaveBeenCalledWith(TOKEN, "Meine Antwort");
    expect(await screen.findByRole("status")).toHaveTextContent("Ihre Antwort wurde übermittelt");
    expect(screen.getByRole("status")).toHaveTextContent("Eingegangen am");
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  });

  test("an empty or whitespace-only answer is rejected locally and never submitted", async () => {
    const { action, user } = setup({ outcome: "submitted", answeredAt: "2026-11-05T10:00:00Z" });

    await user.click(screen.getByRole("button", { name: "Antwort senden" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Bitte geben Sie eine Antwort ein.");
    await user.type(screen.getByLabelText(/Ihre Antwort/), "   ");
    await user.click(screen.getByRole("button", { name: "Antwort senden" }));

    expect(action).not.toHaveBeenCalled();
  });

  test("limits the length of the answer in the field", () => {
    setup({ outcome: "submitted", answeredAt: "x" });
    expect(screen.getByLabelText(/Ihre Antwort/)).toHaveAttribute("maxlength", "5000");
  });

  test("the button is disabled while sending, so a double click cannot submit twice", async () => {
    let release: (value: InformationRequestSubmitResult) => void = () => undefined;
    const pending = new Promise<InformationRequestSubmitResult>((resolve) => {
      release = resolve;
    });
    const { action, user } = setup(pending);

    await user.type(screen.getByLabelText(/Ihre Antwort/), "Antwort");
    await user.click(screen.getByRole("button", { name: "Antwort senden" }));
    expect(screen.getByRole("button", { name: "Wird gesendet…" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Wird gesendet…" }));
    release({ outcome: "submitted", answeredAt: "2026-11-05T10:00:00Z" });

    await screen.findByRole("status");
    expect(action).toHaveBeenCalledTimes(1);
  });

  test("a failure keeps the typed text and allows another try", async () => {
    const { action, user } = setup({ outcome: "error" });

    await user.type(screen.getByLabelText(/Ihre Antwort/), "Wichtiger langer Text");
    await user.click(screen.getByRole("button", { name: "Antwort senden" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Ihr Text bleibt erhalten");
    expect(screen.getByLabelText(/Ihre Antwort/)).toHaveValue("Wichtiger langer Text");
    expect(screen.getByRole("button", { name: "Antwort senden" })).toBeEnabled();
    await user.click(screen.getByRole("button", { name: "Antwort senden" }));
    expect(action).toHaveBeenCalledTimes(2);
  });

  test("a thrown action is handled like a failure", async () => {
    const { user } = setup(new Error("network"));
    await user.type(screen.getByLabelText(/Ihre Antwort/), "Text");
    await user.click(screen.getByRole("button", { name: "Antwort senden" }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.getByLabelText(/Ihre Antwort/)).toHaveValue("Text");
  });

  test("an answer that was already stored is shown as such, not as a new submission", async () => {
    const { user } = setup({ outcome: "already_answered", answeredAt: "2026-11-05T09:00:00Z" });
    await user.type(screen.getByLabelText(/Ihre Antwort/), "Zweiter Versuch");
    await user.click(screen.getByRole("button", { name: "Antwort senden" }));
    expect(await screen.findByRole("status")).toHaveTextContent("Antwort bereits übermittelt");
  });

  test.each([
    [{ outcome: "expired" } as const, "abgelaufen"],
    [{ outcome: "invalid" } as const, "nicht mehr gültig"],
  ])("%j closes the form with a clear message", async (result, fragment) => {
    const { user } = setup(result);
    await user.type(screen.getByLabelText(/Ihre Antwort/), "Text");
    await user.click(screen.getByRole("button", { name: "Antwort senden" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(fragment);
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  });
});
