// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import { CompletionDocumentCard } from "@/components/belehrungen/completion-document-card";
import type { CompletionDocumentView } from "@/lib/belehrungen/completion/service";

const base: CompletionDocumentView = {
  state: "finalized",
  submittedAt: "2026-11-10T14:30:00Z",
  generatedAt: "2026-11-10T14:31:00Z",
  byteSize: 1000,
  attemptCount: 1,
  errorCode: null,
  leaseExpired: false,
};
const retry = <button>Erneut</button>;

describe("CompletionDocumentCard", () => {
  test("finalized shows open and download links, no retry", () => {
    render(<CompletionDocumentCard view={base} href="/x/completion" retry={retry} />);
    expect(screen.getByRole("link", { name: "Öffnen" })).toHaveAttribute("href", "/x/completion");
    expect(screen.getByRole("link", { name: "Herunterladen" })).toHaveAttribute("href", "/x/completion?download=1");
    expect(screen.queryByText("Erneut")).toBeNull();
  });

  test.each([
    [{ state: "failed", errorCode: "storage_failed" }, true],
    [{ state: "failed", errorCode: "identity_unavailable" }, true],
    [{ state: "pending" }, true],
    [{ state: "generating", leaseExpired: true }, true],
    [{ state: "generating", leaseExpired: false }, false],
  ] as const)("%j retry visible=%s and no links", (patch, visible) => {
    render(<CompletionDocumentCard view={{ ...base, ...patch, generatedAt: null }} href="/x" retry={retry} />);
    expect(!!screen.queryByText("Erneut")).toBe(visible);
    expect(screen.queryByRole("link")).toBeNull();
  });

  test("a missing Personalnummer is explained, not shown as a generic failure, and stays recoverable", () => {
    render(
      <CompletionDocumentCard
        view={{ ...base, state: "failed", errorCode: "identity_unavailable", generatedAt: null }}
        href="/x"
        retry={retry}
      />,
    );
    expect(screen.getByText(/wartet auf die Zuordnung einer Personalnummer/)).toBeInTheDocument();
    expect(screen.queryByText("Die Erstellung ist fehlgeschlagen.")).toBeNull();
    expect(screen.getByText("Erneut")).toBeInTheDocument();
  });

  test("not_available renders nothing", () => {
    const { container } = render(<CompletionDocumentCard view={{ ...base, state: "not_available" }} href="/x" />);
    expect(container).toBeEmptyDOMElement();
  });
});
