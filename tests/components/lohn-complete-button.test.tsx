// @vitest-environment jsdom
import { beforeEach, describe, expect, test, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { LohnCompleteButton } from "@/components/lohn/lohn-complete-button";
import { completeReviewAction } from "@/app/lohn/(dashboard)/applicants/[applicantId]/actions";

const refreshMock = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: refreshMock }) }));
vi.mock("@/app/lohn/(dashboard)/applicants/[applicantId]/actions", () => ({ completeReviewAction: vi.fn() }));
const mockedComplete = vi.mocked(completeReviewAction);

beforeEach(() => {
  refreshMock.mockReset();
  mockedComplete.mockReset();
});

describe("LohnCompleteButton", () => {
  test("sends exactly the document versions that were on screen and confirms", async () => {
    mockedComplete.mockResolvedValue({ success: true, changed: true });
    render(<LohnCompleteButton applicantId="a1" seenDocumentIds={["d1", "d2"]} canComplete alreadyCompletedBefore={false} />);

    await userEvent.click(screen.getByRole("button", { name: "Als erledigt markieren" }));

    expect(mockedComplete).toHaveBeenCalledWith("a1", ["d1", "d2"]);
    expect(await screen.findByRole("status")).toHaveTextContent("Als erledigt markiert.");
    expect(refreshMock).toHaveBeenCalled();
  });

  test("for an applicant who was completed before, the label names the new documents", () => {
    render(<LohnCompleteButton applicantId="a1" seenDocumentIds={[]} canComplete alreadyCompletedBefore />);
    expect(screen.getByRole("button", { name: "Neue Dokumente als erledigt markieren" })).toBeInTheDocument();
  });

  test("a failure shows the error and keeps the button available", async () => {
    mockedComplete.mockResolvedValue({ success: false, error: "Fehler." });
    render(<LohnCompleteButton applicantId="a1" seenDocumentIds={[]} canComplete alreadyCompletedBefore={false} />);

    await userEvent.click(screen.getByRole("button", { name: "Als erledigt markieren" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Fehler.");
    expect(screen.getByRole("button", { name: "Als erledigt markieren" })).toBeEnabled();
    expect(refreshMock).not.toHaveBeenCalled();
  });

  test("is enabled and shows no explanation when completion is available", () => {
    render(<LohnCompleteButton applicantId="a1" seenDocumentIds={[]} canComplete alreadyCompletedBefore={false} />);
    expect(screen.getByRole("button", { name: "Als erledigt markieren" })).toBeEnabled();
    expect(screen.queryByText("Bitte prüfen Sie zuerst alle aktuellen Dokumente.")).not.toBeInTheDocument();
  });

  test("is disabled with an explanation while unchecked documents remain, and never submits", async () => {
    render(<LohnCompleteButton applicantId="a1" seenDocumentIds={["d1"]} canComplete={false} alreadyCompletedBefore={false} />);
    const button = screen.getByRole("button", { name: "Als erledigt markieren" });
    expect(button).toBeDisabled();
    expect(screen.getByText("Bitte prüfen Sie zuerst alle aktuellen Dokumente.")).toBeInTheDocument();
    await userEvent.click(button);
    expect(mockedComplete).not.toHaveBeenCalled();
  });

  test("a Nachreichung-offen applicant keeps its wording when blocked", () => {
    render(<LohnCompleteButton applicantId="a1" seenDocumentIds={[]} canComplete={false} alreadyCompletedBefore />);
    expect(screen.getByRole("button", { name: "Neue Dokumente als erledigt markieren" })).toBeDisabled();
  });
});
