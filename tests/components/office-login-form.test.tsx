// @vitest-environment jsdom
import { describe, expect, test, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { OfficeLoginForm } from "@/components/office/office-login-form";
import { officeSignInAction } from "@/app/office/login/actions";

// app/office/login/actions.ts is mocked at its module boundary — the
// real module transitively imports "server-only" and Next-only request
// APIs that only work inside a real Next.js request, exactly as already
// established for start-form.test.tsx / app/start/actions.ts.
vi.mock("@/app/office/login/actions", () => ({
  officeSignInAction: vi.fn(),
}));

const mockedSignInAction = vi.mocked(officeSignInAction);

describe("OfficeLoginForm", () => {
  test("renders email and password fields", () => {
    render(<OfficeLoginForm />);

    expect(screen.getByLabelText("E-Mail-Adresse")).toBeInTheDocument();
    expect(screen.getByLabelText("Passwort")).toBeInTheDocument();
  });

  test("renders correct input types", () => {
    render(<OfficeLoginForm />);

    expect(screen.getByLabelText("E-Mail-Adresse")).toHaveAttribute("type", "email");
    expect(screen.getByLabelText("Passwort")).toHaveAttribute("type", "password");
  });

  test("valid input calls the mocked sign-in action exactly once", async () => {
    const user = userEvent.setup();
    mockedSignInAction.mockResolvedValue({ error: "" } as never);
    render(<OfficeLoginForm />);

    await user.type(screen.getByLabelText("E-Mail-Adresse"), "office@powerpeople.example");
    await user.type(screen.getByLabelText("Passwort"), "correct horse battery staple");
    await user.click(screen.getByRole("button", { name: "Anmelden" }));

    await waitFor(() => expect(mockedSignInAction).toHaveBeenCalledTimes(1));
    expect(mockedSignInAction).toHaveBeenCalledWith({
      email: "office@powerpeople.example",
      password: "correct horse battery staple",
    });
  });

  test("empty email shows the required error and does not call the action", async () => {
    const user = userEvent.setup();
    render(<OfficeLoginForm />);

    await user.type(screen.getByLabelText("Passwort"), "some-password");
    await user.click(screen.getByRole("button", { name: "Anmelden" }));

    expect(await screen.findByText("E-Mail-Adresse ist erforderlich.")).toBeInTheDocument();
    expect(mockedSignInAction).not.toHaveBeenCalled();
  });

  test("empty password shows the required error and does not call the action", async () => {
    const user = userEvent.setup();
    render(<OfficeLoginForm />);

    await user.type(screen.getByLabelText("E-Mail-Adresse"), "office@powerpeople.example");
    await user.click(screen.getByRole("button", { name: "Anmelden" }));

    expect(await screen.findByText("Passwort ist erforderlich.")).toBeInTheDocument();
    expect(mockedSignInAction).not.toHaveBeenCalled();
  });

  test("generic denial error from the action renders with role=alert", async () => {
    const user = userEvent.setup();
    mockedSignInAction.mockResolvedValue({
      error: "E-Mail-Adresse oder Passwort ist falsch.",
    } as never);
    render(<OfficeLoginForm />);

    await user.type(screen.getByLabelText("E-Mail-Adresse"), "office@powerpeople.example");
    await user.type(screen.getByLabelText("Passwort"), "wrong-password");
    await user.click(screen.getByRole("button", { name: "Anmelden" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("E-Mail-Adresse oder Passwort ist falsch.");
  });

  test("service-error message from the action renders distinctly, with role=alert", async () => {
    const user = userEvent.setup();
    mockedSignInAction.mockResolvedValue({
      error: "Anmeldung derzeit nicht möglich. Bitte versuchen Sie es später erneut.",
    } as never);
    render(<OfficeLoginForm />);

    await user.type(screen.getByLabelText("E-Mail-Adresse"), "office@powerpeople.example");
    await user.type(screen.getByLabelText("Passwort"), "correct horse battery staple");
    await user.click(screen.getByRole("button", { name: "Anmelden" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "Anmeldung derzeit nicht möglich. Bitte versuchen Sie es später erneut.",
    );
  });

  test("submit button is disabled while the action is pending", async () => {
    const user = userEvent.setup();
    let resolveAction!: (value: { error: string }) => void;
    mockedSignInAction.mockImplementation(
      () => new Promise((resolve) => { resolveAction = resolve; }),
    );
    render(<OfficeLoginForm />);

    await user.type(screen.getByLabelText("E-Mail-Adresse"), "office@powerpeople.example");
    await user.type(screen.getByLabelText("Passwort"), "correct horse battery staple");

    const submitButton = screen.getByRole("button", { name: "Anmelden" });
    expect(submitButton).not.toBeDisabled();

    await user.click(submitButton);
    await waitFor(() => expect(submitButton).toBeDisabled());

    resolveAction({ error: "" });
    await waitFor(() => expect(submitButton).not.toBeDisabled());
  });

  test("successful result shows no error and defers navigation to the server action's own redirect", async () => {
    const user = userEvent.setup();
    // The real action never returns on success — it calls next/navigation
    // redirect() itself, server-side.
    mockedSignInAction.mockResolvedValue(undefined as never);
    render(<OfficeLoginForm />);

    await user.type(screen.getByLabelText("E-Mail-Adresse"), "office@powerpeople.example");
    await user.type(screen.getByLabelText("Passwort"), "correct horse battery staple");
    await user.click(screen.getByRole("button", { name: "Anmelden" }));

    await waitFor(() => expect(mockedSignInAction).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
