"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { ChevronDown, ChevronUp, Search, X } from "lucide-react";
import { highlightParts } from "@/lib/office/find-match";
import type { FindMatch, FindResponse } from "@/lib/office/find-types";

const DEBOUNCE_MS = 250;
const MAX_SUGGESTIONS = 8;

type FindContextValue = { query: string };
const FindContext = createContext<FindContextValue>({ query: "" });

/** A displayed name with the characters the current search hit marked. Renders plain text outside a FindScope. */
export function HighlightedName({ text }: { text: string }) {
  const { query } = useContext(FindContext);
  const parts = useMemo(() => highlightParts(text, query), [text, query]);
  if (parts.length === 1 && !parts[0].match) return <>{text}</>;
  return (
    <>
      {parts.map((part, i) =>
        part.match ? (
          <mark key={i} data-testid="find-highlight" className="rounded bg-yellow-200 px-0.5 text-inherit">
            {part.text}
          </mark>
        ) : (
          <span key={i}>{part.text}</span>
        ),
      )}
    </>
  );
}

type FindScopeProps = {
  /** Server-side search source (see lib/office/find-sources.ts). */
  source: string;
  /** Endpoint answering `?source=&q=` plus `params`. */
  endpoint?: string;
  /** Page of the table currently rendered. */
  page: number;
  /** Filters / view / sort that the table URL and the match computation must keep. */
  params?: Record<string, string>;
  /** Path of the table; page navigation is `<basePath>?<params>&page=N&find=..&at=..`. */
  basePath: string;
  placeholder?: string;
  children: ReactNode;
};

/** Record ids are database keys; quotes and backslashes are escaped so the selector can never break. */
function escapeAttr(value: string): string {
  return value.replace(/["\\]/g, "\\$&");
}

function scrollToRecord(id: string, previous: { current: string | null }): boolean {
  const el = document.querySelector<HTMLElement>(`[data-record-id="${escapeAttr(id)}"]`);
  if (!el) return false;
  if (previous.current && previous.current !== id) {
    document.querySelector(`[data-record-id="${escapeAttr(previous.current)}"]`)?.removeAttribute("data-find-active");
  }
  el.setAttribute("data-find-active", "true");
  previous.current = id;
  const rect = el.getBoundingClientRect();
  const visible = rect.top >= 0 && rect.bottom <= window.innerHeight;
  if (!visible) {
    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    el.scrollIntoView({ block: "center", behavior: reduce ? "auto" : "smooth" });
  }
  return true;
}

/**
 * Find-in-table (not a filter): the table keeps all its rows. Typing searches the whole authorized dataset on the
 * server (debounced, stale answers dropped), lists the hits in a compact suggestion box, jumps to the first hit
 * (switching to its page when needed), highlights the matching characters and the active row, and offers
 * Previous / Next, a 1 / n counter and ArrowUp / ArrowDown / Enter. Rows are located by their stable
 * `data-record-id`, so pagination and re-renders cannot desynchronize it.
 */
export function FindScope({ source, endpoint = "/api/office/find", page, params = {}, basePath, placeholder = "Name suchen", children }: FindScopeProps) {
  const router = useRouter();
  const pathname = usePathname();
  const urlParams = useSearchParams();
  const listId = useId();
  const initialFind = urlParams.get("find") ?? "";
  const initialAt = urlParams.get("at");

  const [input, setInput] = useState(initialFind);
  const [query, setQuery] = useState(initialFind);
  const [matches, setMatches] = useState<FindMatch[]>([]);
  const [activeId, setActiveId] = useState<string | null>(initialAt);
  const [status, setStatus] = useState<"idle" | "loading" | "done" | "error">(initialFind ? "loading" : "idle");
  const [open, setOpen] = useState(false);
  const requestSeq = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const previousActive = useRef<string | null>(null);
  const paramsKey = JSON.stringify(params);

  const activeIndex = matches.findIndex((m) => m.id === activeId);

  const hrefFor = useCallback(
    (targetPage: number, find: string, at: string) => {
      const q = new URLSearchParams(JSON.parse(paramsKey) as Record<string, string>);
      if (targetPage > 1) q.set("page", String(targetPage));
      q.set("find", find);
      q.set("at", at);
      return `${basePath}?${q.toString()}`;
    },
    [basePath, paramsKey],
  );

  // Fetch matches (debounced; the latest request wins, older ones are aborted and ignored).
  useEffect(() => {
    const term = input.trim();
    if (term === "") return; // clearing is handled by changeInput
    const timer = window.setTimeout(async () => {
      const seq = ++requestSeq.current;
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      try {
        const q = new URLSearchParams({ source, term, ...(JSON.parse(paramsKey) as Record<string, string>) });
        const response = await fetch(`${endpoint}?${q.toString()}`, { signal: controller.signal, credentials: "same-origin" });
        if (!response.ok) throw new Error("find failed");
        const body = (await response.json()) as FindResponse;
        if (seq !== requestSeq.current) return; // a newer search started
        setQuery(term);
        setMatches(body.matches);
        setStatus("done");
        setOpen(true);
        setActiveId((current) => (current && body.matches.some((m) => m.id === current) ? current : (body.matches[0]?.id ?? null)));
      } catch (error) {
        if ((error as { name?: string }).name === "AbortError" || seq !== requestSeq.current) return;
        setMatches([]);
        setStatus("error");
      }
    }, DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [input, source, endpoint, paramsKey]);

  // Bring the active record into view: switch page when it lives elsewhere, otherwise scroll + highlight.
  const activeMatch = matches.find((m) => m.id === activeId) ?? null;
  useEffect(() => {
    if (!activeMatch) return;
    if (activeMatch.page !== page) {
      router.push(hrefFor(activeMatch.page, query, activeMatch.id), { scroll: false });
      return;
    }
    // the rows of this page may mount a moment later (navigation just finished)
    if (scrollToRecord(activeMatch.id, previousActive)) return;
    const frame = window.requestAnimationFrame(() => scrollToRecord(activeMatch.id, previousActive));
    return () => window.cancelAnimationFrame(frame);
  }, [activeMatch, page, query, router, hrefFor, pathname]);

  // Typing or clearing. An emptied field restores the normal table presentation at once.
  function changeInput(value: string) {
    setInput(value);
    if (value.trim() !== "") {
      setStatus("loading");
      return;
    }
    abortRef.current?.abort();
    requestSeq.current += 1;
    setQuery("");
    setMatches([]);
    setStatus("idle");
    setOpen(false);
    setActiveId(null);
    if (previousActive.current) {
      document.querySelector(`[data-record-id="${escapeAttr(previousActive.current)}"]`)?.removeAttribute("data-find-active");
      previousActive.current = null;
    }
    if (urlParams.get("find") !== null) {
      const q = new URLSearchParams(urlParams.toString());
      q.delete("find");
      q.delete("at");
      router.replace(q.toString() ? `${basePath}?${q.toString()}` : basePath, { scroll: false });
    }
  }

  function step(delta: number) {
    if (matches.length === 0) return;
    const from = activeIndex === -1 ? (delta > 0 ? -1 : 0) : activeIndex;
    const next = (from + delta + matches.length) % matches.length;
    setActiveId(matches[next].id);
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setOpen(true);
      step(1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setOpen(true);
      step(-1);
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (open && matches.length > 0) setOpen(false);
      else step(1);
    } else if (event.key === "Escape") {
      setOpen(false);
    }
  }

  const counter = matches.length > 0 ? `${activeIndex === -1 ? 0 : activeIndex + 1} / ${matches.length}` : null;
  const windowStart = Math.max(0, activeIndex - MAX_SUGGESTIONS + 1);
  const suggestions = matches.slice(windowStart, windowStart + MAX_SUGGESTIONS);

  return (
    <FindContext.Provider value={{ query }}>
      <div className="flex min-w-0 flex-col gap-6">
        <div role="search" className="relative flex flex-col gap-1 sm:max-w-xl">
          <label htmlFor={`${listId}-input`} className="text-sm font-medium text-brand-charcoal">
            In Tabelle finden
          </label>
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative min-w-0 flex-1 basis-48">
              <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-brand-muted" aria-hidden="true" />
              <input
                id={`${listId}-input`}
                data-testid="find-input"
                type="search"
                role="combobox"
                aria-expanded={open && matches.length > 0}
                aria-controls={`${listId}-list`}
                aria-activedescendant={open && activeIndex >= 0 ? `${listId}-opt-${activeIndex}` : undefined}
                aria-autocomplete="list"
                autoComplete="off"
                maxLength={100}
                value={input}
                onChange={(event) => changeInput(event.target.value)}
                onKeyDown={onKeyDown}
                onFocus={() => matches.length > 0 && setOpen(true)}
                placeholder={placeholder}
                className="w-full min-w-0 rounded-lg border border-brand-border bg-white py-2.5 pl-9 pr-9 text-brand-charcoal outline-none focus:border-brand-pink focus:ring-2 focus:ring-brand-pink/30"
              />
              {input ? (
                <button
                  type="button"
                  aria-label="Suche leeren"
                  onClick={() => changeInput("")}
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-brand-muted hover:text-brand-charcoal focus-visible:ring-2 focus-visible:ring-brand-pink"
                >
                  <X className="size-4" aria-hidden="true" />
                </button>
              ) : null}
            </div>
            <span data-testid="find-counter" aria-live="polite" className="min-w-14 text-center text-sm tabular-nums text-brand-muted">
              {status === "loading" ? "…" : (counter ?? "")}
            </span>
            <button
              type="button"
              aria-label="Vorheriger Treffer"
              disabled={matches.length === 0}
              onClick={() => step(-1)}
              className="rounded-lg p-2 ring-1 ring-inset ring-brand-border hover:bg-brand-bg-secondary disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-brand-pink"
            >
              <ChevronUp className="size-4" aria-hidden="true" />
            </button>
            <button
              type="button"
              aria-label="Nächster Treffer"
              disabled={matches.length === 0}
              onClick={() => step(1)}
              className="rounded-lg p-2 ring-1 ring-inset ring-brand-border hover:bg-brand-bg-secondary disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-brand-pink"
            >
              <ChevronDown className="size-4" aria-hidden="true" />
            </button>
          </div>
          {status === "done" && matches.length === 0 ? (
            <p role="status" data-testid="find-empty" className="text-sm text-brand-muted">
              Keine Treffer für „{query}“.
            </p>
          ) : null}
          {status === "error" ? (
            <p role="alert" className="text-sm text-red-700">
              Die Suche ist fehlgeschlagen. Bitte erneut versuchen.
            </p>
          ) : null}
          {open && matches.length > 0 ? (
            <ul
              id={`${listId}-list`}
              role="listbox"
              data-testid="find-listbox"
              aria-label="Treffer"
              className="absolute left-0 right-0 top-full z-20 mt-1 max-h-72 overflow-auto rounded-lg border border-brand-border bg-white py-1 shadow-lg"
            >
              {suggestions.map((m) => {
                const index = matches.indexOf(m);
                const active = index === activeIndex;
                return (
                  <li
                    key={m.id}
                    id={`${listId}-opt-${index}`}
                    role="option"
                    aria-selected={active}
                    onMouseDown={(event) => {
                      event.preventDefault();
                      setActiveId(m.id);
                      setOpen(false);
                    }}
                    className={`flex cursor-pointer items-center justify-between gap-3 px-3 py-2 text-sm ${active ? "bg-brand-pink/10" : "hover:bg-brand-bg-secondary"}`}
                  >
                    <span className="min-w-0 truncate text-brand-charcoal">
                      <HighlightedName text={m.label} />
                    </span>
                    <span className="shrink-0 text-xs text-brand-muted">Seite {m.page}</span>
                  </li>
                );
              })}
            </ul>
          ) : null}
        </div>
        {children}
      </div>
    </FindContext.Provider>
  );
}
