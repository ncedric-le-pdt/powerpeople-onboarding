// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { act, configure, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { FindScope, HighlightedName } from "@/components/office/find-in-table";
import type { FindMatch } from "@/lib/office/find-types";

const { push, replace, searchParams } = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), searchParams: { value: new URLSearchParams() } }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push, replace, refresh: vi.fn() }),
  usePathname: () => "/office/updates",
  useSearchParams: () => searchParams.value,
}));

// the debounce plus the shared CPU of a full-suite run need more than the 1s default
configure({ asyncUtilTimeout: 5000 });

const M = (id: string, label: string, page = 1): FindMatch => ({ id, label, page });
const MATCHES = [M("a", "Maria Alt"), M("b", "Mara Berg"), M("c", "Marc Cohn", 2)];

let scrollSpy: ReturnType<typeof vi.fn>;
let fetchMock: ReturnType<typeof vi.fn>;

function respond(matches: FindMatch[]) {
  return { ok: true, json: async () => ({ matches, total: matches.length, truncated: false }) } as Response;
}

function Rows({ ids, page = 1 }: { ids: string[]; page?: number }) {
  return (
    <ul>
      {ids.map((id) => (
        <li key={id} data-record-id={id} data-testid={`row-${id}`}>
          <HighlightedName text={MATCHES.find((m) => m.id === id)?.label ?? id} />
        </li>
      ))}
      <li data-testid="page">{page}</li>
    </ul>
  );
}

function setup(page = 1, ids = ["a", "b", "x"]) {
  const utils = render(
    <FindScope source="updates" basePath="/office/updates" page={page} params={{ view: "archive" }}>
      <Rows ids={ids} page={page} />
    </FindScope>,
  );
  return { ...utils, input: screen.getByRole("combobox") };
}

beforeEach(() => {
  push.mockReset();
  replace.mockReset();
  searchParams.value = new URLSearchParams();
  scrollSpy = vi.fn();
  Element.prototype.scrollIntoView = scrollSpy as unknown as typeof Element.prototype.scrollIntoView;
  // every row is outside the viewport unless a test says otherwise
  Element.prototype.getBoundingClientRect = () => ({ top: 2000, bottom: 2040, left: 0, right: 10, width: 10, height: 40, x: 0, y: 2000, toJSON() {} }) as DOMRect;
  window.matchMedia = ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
  fetchMock = vi.fn().mockResolvedValue(respond(MATCHES));
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe("FindScope", () => {
  test("typing searches (debounced), selects the first match, scrolls to it and highlights row and characters", async () => {
    const user = userEvent.setup();
    const { input } = setup();
    await user.type(input, "mar");
    await waitFor(() => expect(screen.getByTestId("find-counter")).toHaveTextContent("1 / 3"));
    expect(fetchMock).toHaveBeenCalledTimes(1); // three keystrokes, one request
    const url = new URL(fetchMock.mock.calls[0][0], "http://x");
    expect(url.searchParams.get("source")).toBe("updates");
    expect(url.searchParams.get("term")).toBe("mar");
    expect(url.searchParams.get("view")).toBe("archive"); // filters travel with the search
    expect(screen.getByTestId("row-a")).toHaveAttribute("data-find-active", "true");
    expect(scrollSpy).toHaveBeenCalledWith({ block: "center", behavior: "smooth" });
    // rows are kept (not filtered): the surrounding row is still there
    expect(screen.getByTestId("row-x")).toBeInTheDocument();
    expect(screen.getByTestId("row-a").querySelector("mark")).toHaveTextContent("Mar");
    expect(screen.getByRole("listbox")).toBeInTheDocument();
    expect(screen.getAllByRole("option")).toHaveLength(3);
  });

  test("Next and Previous move the active row and the counter, and wrap around", async () => {
    const user = userEvent.setup();
    const { input } = setup(1, ["a", "b", "c"]);
    await user.type(input, "mar");
    await waitFor(() => expect(screen.getByTestId("find-counter")).toHaveTextContent("1 / 3"));
    await user.click(screen.getByRole("button", { name: "Nächster Treffer" }));
    expect(screen.getByTestId("find-counter")).toHaveTextContent("2 / 3");
    expect(screen.getByTestId("row-b")).toHaveAttribute("data-find-active", "true");
    expect(screen.getByTestId("row-a")).not.toHaveAttribute("data-find-active");
    await user.click(screen.getByRole("button", { name: "Vorheriger Treffer" }));
    expect(screen.getByTestId("find-counter")).toHaveTextContent("1 / 3");
    await user.click(screen.getByRole("button", { name: "Vorheriger Treffer" }));
    expect(screen.getByTestId("find-counter")).toHaveTextContent("3 / 3");
  });

  test("ArrowDown / ArrowUp select the next / previous match, Enter confirms and closes the list", async () => {
    const user = userEvent.setup();
    const { input } = setup(1, ["a", "b", "c"]);
    await user.type(input, "mar");
    await waitFor(() => expect(screen.getByTestId("find-counter")).toHaveTextContent("1 / 3"));
    await user.keyboard("{ArrowDown}");
    expect(screen.getByTestId("find-counter")).toHaveTextContent("2 / 3");
    expect(screen.getByRole("option", { selected: true })).toHaveTextContent("Mara Berg");
    await user.keyboard("{ArrowUp}");
    expect(screen.getByTestId("find-counter")).toHaveTextContent("1 / 3");
    await user.keyboard("{Enter}");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    await user.keyboard("{Enter}"); // list closed: Enter steps to the next match like Find in Page
    expect(screen.getByTestId("find-counter")).toHaveTextContent("2 / 3");
  });

  test("a match on another page navigates there by stable id; the highlight follows when the page arrives", async () => {
    const user = userEvent.setup();
    const { input, rerender } = setup(1, ["a", "b"]);
    await user.type(input, "mar");
    await waitFor(() => expect(screen.getByTestId("find-counter")).toHaveTextContent("1 / 3"));
    await user.click(screen.getByRole("button", { name: "Vorheriger Treffer" })); // wraps to the match on page 2
    await waitFor(() => expect(push).toHaveBeenCalledTimes(1));
    const href = push.mock.calls[0][0] as string;
    expect(href).toContain("/office/updates?");
    const q = new URLSearchParams(href.split("?")[1]);
    expect(q.get("page")).toBe("2");
    expect(q.get("find")).toBe("mar");
    expect(q.get("at")).toBe("c");
    expect(q.get("view")).toBe("archive");
    expect(screen.getByTestId("find-counter")).toHaveTextContent("3 / 3");
    // the server renders page 2: the new rows mount, the scope scrolls to and marks the record
    rerender(
      <FindScope source="updates" basePath="/office/updates" page={2} params={{ view: "archive" }}>
        <Rows ids={["c", "y"]} page={2} />
      </FindScope>,
    );
    await waitFor(() => expect(screen.getByTestId("row-c")).toHaveAttribute("data-find-active", "true"));
    expect(push).toHaveBeenCalledTimes(1); // no navigation loop
  });

  test("the first search on a deep link restores the selection from the URL", async () => {
    searchParams.value = new URLSearchParams("find=mar&at=b");
    setup(1, ["a", "b"]);
    await waitFor(() => expect(screen.getByTestId("find-counter")).toHaveTextContent("2 / 3"));
    expect(screen.getByTestId("row-b")).toHaveAttribute("data-find-active", "true");
  });

  test("stale answers are dropped: only the latest search wins, however late the old one answers", async () => {
    let resolveSlow!: (r: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>((r) => (resolveSlow = r)));
    fetchMock.mockImplementationOnce(async () => respond([M("b", "Mara Berg")]));
    const user = userEvent.setup();
    const { input } = setup();
    await user.type(input, "ma");
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await user.type(input, "ra");
    await waitFor(() => expect(screen.getByTestId("find-counter")).toHaveTextContent("1 / 1"));
    await act(async () => resolveSlow(respond(MATCHES))); // the slow, outdated answer arrives last
    expect(screen.getByTestId("find-counter")).toHaveTextContent("1 / 1");
    expect(screen.getByTestId("row-b")).toHaveAttribute("data-find-active", "true");
    expect(screen.getByTestId("row-a")).not.toHaveAttribute("data-find-active");
  });

  test("no results show clear feedback and keep every row", async () => {
    fetchMock.mockResolvedValue(respond([]));
    const user = userEvent.setup();
    const { input } = setup();
    await user.type(input, "zzz");
    expect(await screen.findByTestId("find-empty")).toHaveTextContent("Keine Treffer für „zzz“");
    expect(screen.getByRole("button", { name: "Nächster Treffer" })).toBeDisabled();
    expect(screen.getByTestId("row-a")).toBeInTheDocument();
  });

  test("a failing search shows an error instead of an empty table", async () => {
    fetchMock.mockResolvedValue({ ok: false, json: async () => ({}) } as Response);
    const user = userEvent.setup();
    const { input } = setup();
    await user.type(input, "mar");
    expect(await screen.findByRole("alert")).toHaveTextContent("fehlgeschlagen");
  });

  test("clearing the search removes highlights and the URL state; an empty field never navigates or scrolls", async () => {
    searchParams.value = new URLSearchParams("find=mar&at=a&page=1");
    const user = userEvent.setup();
    const { input } = setup();
    await waitFor(() => expect(screen.getByTestId("find-counter")).toHaveTextContent("1 / 3"));
    scrollSpy.mockClear();
    await user.click(screen.getByRole("button", { name: "Suche leeren" }));
    await waitFor(() => expect(replace).toHaveBeenCalled());
    expect(replace.mock.calls[0][0]).toBe("/office/updates?page=1");
    expect(screen.getByTestId("row-a")).not.toHaveAttribute("data-find-active");
    expect(screen.getByTestId("find-counter")).toHaveTextContent("");
    expect(screen.getByTestId("row-a").querySelector("mark")).toBeNull();
    expect(input).toHaveValue("");
    expect(scrollSpy).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
  });

  test("no scrolling when the active row is already visible; reduced motion uses instant scrolling", async () => {
    Element.prototype.getBoundingClientRect = () => ({ top: 100, bottom: 140, left: 0, right: 10, width: 10, height: 40, x: 0, y: 100, toJSON() {} }) as DOMRect;
    const user = userEvent.setup();
    const { input } = setup();
    await user.type(input, "mar");
    await waitFor(() => expect(screen.getByTestId("row-a")).toHaveAttribute("data-find-active", "true"));
    expect(scrollSpy).not.toHaveBeenCalled();

    Element.prototype.getBoundingClientRect = () => ({ top: 2000, bottom: 2040, left: 0, right: 10, width: 10, height: 40, x: 0, y: 2000, toJSON() {} }) as DOMRect;
    window.matchMedia = ((q: string) => ({ matches: true, media: q, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
    await user.click(screen.getByRole("button", { name: "Nächster Treffer" }));
    expect(scrollSpy).toHaveBeenLastCalledWith({ block: "center", behavior: "auto" });
  });

  test("clicking a suggestion selects exactly that record", async () => {
    const user = userEvent.setup();
    const { input } = setup(1, ["a", "b", "c"]);
    await user.type(input, "mar");
    await waitFor(() => expect(screen.getByTestId("find-counter")).toHaveTextContent("1 / 3"));
    fireEvent.mouseDown(screen.getAllByRole("option")[1]);
    expect(screen.getByTestId("find-counter")).toHaveTextContent("2 / 3");
    expect(screen.getByTestId("row-b")).toHaveAttribute("data-find-active", "true");
  });

  test("controls are labelled for assistive technology", () => {
    setup();
    expect(screen.getByRole("search")).toBeInTheDocument();
    expect(screen.getByRole("combobox")).toHaveAttribute("aria-autocomplete", "list");
    expect(screen.getByTestId("find-counter")).toHaveAttribute("aria-live", "polite");
  });
});

describe("HighlightedName", () => {
  test("is plain text outside a FindScope", () => {
    render(<HighlightedName text="Anna Meier" />);
    expect(screen.getByText("Anna Meier")).toBeInTheDocument();
  });
});
