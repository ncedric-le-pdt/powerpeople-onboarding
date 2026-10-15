// @vitest-environment jsdom
import { beforeEach, describe, expect, test, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const { pushMock } = vi.hoisted(() => ({ pushMock: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: pushMock }) }));
vi.mock("@/app/belehrungen/actions", () => ({ submitBelehrungenAction: vi.fn() }));

import { ReviewForm } from "@/components/belehrungen/review-form";

beforeEach(() => pushMock.mockReset());

const button = () => screen.getByRole("button", { name: /Verbindlich abschließen und absenden|Wird gesendet/ });

describe("ReviewForm", () => {
  test("shows the provisional declaration, the mandatory checkbox and the exact button text", () => {
    render(<ReviewForm canSubmit submit={vi.fn()} />);
    expect(
      screen.getByText(
        "Ich bestätige, dass ich die Sicherheitsbelehrung und die Folgebelehrung zum Infektionsschutz durchgeführt und die dazugehörigen Fragen erfolgreich beantwortet habe.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "Ich bestätige die oben genannten Angaben." })).not.toBeChecked();
    expect(button()).toHaveTextContent("Verbindlich abschließen und absenden");
  });

  test("the button stays disabled without the checkbox, and without both trainings passed", () => {
    const submit = vi.fn().mockResolvedValue({ ok: false, reason: "incomplete" });
    const { rerender } = render(<ReviewForm canSubmit submit={submit} />);
    expect(button()).toBeDisabled();
    // A submit event (Enter key) cannot bypass the unchecked box.
    fireEvent.submit(button().closest("form")!);
    expect(submit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("checkbox"));
    expect(button()).toBeEnabled();

    rerender(<ReviewForm canSubmit={false} submit={submit} />);
    expect(button()).toBeDisabled();
    fireEvent.submit(button().closest("form")!);
    expect(submit).not.toHaveBeenCalled();
    expect(screen.getByText(/sobald beide Belehrungen bestanden sind/)).toBeInTheDocument();
  });

  test("submits the confirmation once, even on a double click, and then shows the confirmation page", async () => {
    let resolve!: (value: unknown) => void;
    const submit = vi.fn().mockReturnValue(new Promise((r) => (resolve = r)));
    render(<ReviewForm canSubmit submit={submit} />);
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.submit(button().closest("form")!);
    fireEvent.submit(button().closest("form")!);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledWith(true);

    resolve({ ok: true, data: { submittedAt: "t", alreadySubmitted: false } });
    await waitFor(() => expect(pushMock).toHaveBeenCalledWith("/belehrungen/abgeschlossen"));
  });

  test("a server refusal is shown and the form can be used again; a lost session leaves the portal", async () => {
    const submit = vi.fn().mockResolvedValue({ ok: false, reason: "incomplete" });
    render(<ReviewForm canSubmit submit={submit} />);
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.submit(button().closest("form")!);
    expect(await screen.findByText("Es sind noch nicht beide Belehrungen abgeschlossen.")).toBeInTheDocument();
    expect(button()).toBeEnabled();

    submit.mockResolvedValue({ ok: false, reason: "session" });
    fireEvent.submit(button().closest("form")!);
    await waitFor(() => expect(pushMock).toHaveBeenCalledWith("/belehrungen/ungueltig?grund=sitzung"));
  });
});
