"use client";

import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { useRouter } from "next/navigation";
import { Search } from "lucide-react";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { WorkflowStatusBadge } from "@/components/office/workflow-status-badge";
import { formatApplicantName } from "@/lib/office/applicant-labels";
import { buildApplicantListHref, type ApplicantListParams } from "@/lib/office/applicant-list-params";
import type { OfficeApplicantListItem } from "@/lib/office/applicants-list-service";
import { searchApplicantSuggestionsAction } from "@/app/office/(dashboard)/applicants/actions";

const DEBOUNCE_MS = 250;
const MIN_QUERY_LENGTH = 1;

type ApplicantSearchAutocompleteProps = {
  current: ApplicantListParams;
};

/**
 * The Office applicant search box: a normal "commit on submit" text
 * search (Enter or the Suchen button — unchanged from before) plus a
 * live suggestions dropdown layered on top of it. The dropdown is
 * purely a navigation shortcut to one applicant's detail page; it never
 * replaces or bypasses the real search — pressing Enter with nothing
 * highlighted, or clicking Suchen, still runs the full list-page search
 * exactly as before.
 *
 * Suggestions come from searchApplicantSuggestionsAction, which calls
 * the exact same listOfficeApplicants() the list page itself uses —
 * no second search implementation. Debounced (250ms) and guarded
 * against out-of-order responses via an incrementing request id, so a
 * fast typist never sees an older query's results flash in after a
 * newer one.
 */
export function ApplicantSearchAutocomplete({ current }: ApplicantSearchAutocompleteProps) {
  const router = useRouter();
  const [query, setQuery] = useState(current.search ?? "");
  const [suggestions, setSuggestions] = useState<OfficeApplicantListItem[]>([]);
  const [isOpen, setIsOpen] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [highlightedIndex, setHighlightedIndex] = useState(-1);

  const containerRef = useRef<HTMLDivElement>(null);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latestRequestIdRef = useRef(0);

  useEffect(() => {
    return () => {
      if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    function handlePointerDown(event: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setIsOpen(false);
      }
    }
    document.addEventListener("mousedown", handlePointerDown);
    return () => document.removeEventListener("mousedown", handlePointerDown);
  }, [isOpen]);

  function scheduleFetch(rawQuery: string) {
    if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);

    const trimmed = rawQuery.trim();
    if (trimmed.length < MIN_QUERY_LENGTH) {
      setSuggestions([]);
      setIsLoading(false);
      setIsOpen(false);
      return;
    }

    setIsLoading(true);
    debounceTimerRef.current = setTimeout(async () => {
      const requestId = ++latestRequestIdRef.current;
      const result = await searchApplicantSuggestionsAction(trimmed);
      // Stale response (a newer keystroke already fired a request) —
      // discarded regardless of success/failure, never applied out of order.
      if (requestId !== latestRequestIdRef.current) return;

      setIsLoading(false);
      setSuggestions(result.success ? result.items : []);
      setIsOpen(true);
      setHighlightedIndex(-1);
    }, DEBOUNCE_MS);
  }

  function handleInputChange(value: string) {
    setQuery(value);
    scheduleFetch(value);
  }

  function goToApplicant(applicantId: string) {
    setIsOpen(false);
    router.push(`/office/applicants/${applicantId}`);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "ArrowDown") {
      if (!isOpen || suggestions.length === 0) return;
      event.preventDefault();
      setHighlightedIndex((index) => Math.min(index + 1, suggestions.length - 1));
      return;
    }

    if (event.key === "ArrowUp") {
      if (!isOpen || suggestions.length === 0) return;
      event.preventDefault();
      setHighlightedIndex((index) => Math.max(index - 1, 0));
      return;
    }

    if (event.key === "Enter") {
      if (isOpen && highlightedIndex >= 0 && suggestions[highlightedIndex]) {
        event.preventDefault();
        goToApplicant(suggestions[highlightedIndex].applicantId);
      }
      // Otherwise: let the form's own onSubmit run the normal search.
      return;
    }

    if (event.key === "Escape") {
      if (!isOpen) return;
      event.preventDefault();
      setIsOpen(false);
    }
  }

  function handleSearchSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setIsOpen(false);
    const trimmed = query.trim();
    router.push(buildApplicantListHref(current, { search: trimmed ? trimmed : null, page: 1 }));
  }

  const listboxId = "applicant-search-suggestions";
  const activeOptionId =
    isOpen && highlightedIndex >= 0 && suggestions[highlightedIndex]
      ? `${listboxId}-option-${highlightedIndex}`
      : undefined;

  return (
    <div ref={containerRef} className="relative flex flex-1 sm:min-w-[240px]">
      <form onSubmit={handleSearchSubmit} className="flex w-full items-end gap-2">
        <Input
          name="search"
          label="Suche"
          placeholder="Name, E-Mail, Bewerber-ID oder Telefon"
          value={query}
          onChange={(event) => handleInputChange(event.target.value)}
          onKeyDown={handleKeyDown}
          onFocus={() => {
            if (suggestions.length > 0) setIsOpen(true);
          }}
          className="w-full"
          role="combobox"
          aria-expanded={isOpen}
          aria-controls={listboxId}
          aria-activedescendant={activeOptionId}
          aria-autocomplete="list"
          autoComplete="off"
        />
        <Button type="submit" variant="secondary" aria-label="Suchen">
          <Search className="size-4" aria-hidden="true" />
        </Button>
      </form>

      {isOpen && (
        <ul
          id={listboxId}
          role="listbox"
          aria-label="Bewerber:innen-Vorschläge"
          className="absolute top-full left-0 z-10 mt-1 max-h-80 w-[max(calc(100%-2.75rem),20rem)] overflow-auto rounded-lg border border-brand-border bg-white py-1 shadow-md"
        >
          {isLoading && <li className="px-4 py-2 text-sm text-brand-muted">Suche läuft…</li>}
          {!isLoading && suggestions.length === 0 && (
            <li className="px-4 py-2 text-sm text-brand-muted">Keine Treffer</li>
          )}
          {!isLoading &&
            suggestions.map((item, index) => {
              const isHighlighted = index === highlightedIndex;
              const name = formatApplicantName(item.firstName, item.lastName);
              return (
                <li
                  key={item.applicantId}
                  id={`${listboxId}-option-${index}`}
                  role="option"
                  aria-selected={isHighlighted}
                  onMouseEnter={() => setHighlightedIndex(index)}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => goToApplicant(item.applicantId)}
                  className={`flex cursor-pointer items-center justify-between gap-3 px-4 py-2 text-sm ${
                    isHighlighted ? "bg-brand-pink/10" : ""
                  }`}
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium text-brand-charcoal">{name}</span>
                    <span className="block truncate text-xs text-brand-muted">{item.email}</span>
                  </span>
                  <span className="shrink-0">
                    {item.operationalOutcome && item.operationalOutcome !== "active" ? (
                      <span className="rounded-full bg-brand-bg-secondary px-2 py-0.5 text-xs font-medium text-brand-muted" data-testid="suggestion-outcome">
                        {item.operationalOutcome === "nicht_angetreten" ? "Nicht angetreten" : "Manuell erledigt"}
                      </span>
                    ) : item.notAttended ? (
                      <span className="rounded-full bg-brand-bg-secondary px-2 py-0.5 text-xs font-medium text-brand-muted" data-testid="suggestion-outcome">
                        Nicht angetreten
                      </span>
                    ) : (
                      <WorkflowStatusBadge status={item.workflowStatus} />
                    )}
                  </span>
                </li>
              );
            })}
        </ul>
      )}
    </div>
  );
}
