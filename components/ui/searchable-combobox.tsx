"use client";

import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { ChevronDown } from "lucide-react";
import { clsx } from "clsx";
import { normalizeForSearch } from "@/lib/utils/text-search";

export type SearchableComboboxOption = {
  value: string;
  label: string;
  searchTerms?: string[];
  leadingContent?: ReactNode;
  /** Rendered visually secondary (muted, right-aligned) in the listbox
   * row only — never shown in the closed control, and not part of the
   * text used for filtering (searchTerms covers that separately). */
  secondaryText?: string;
};

type SearchableComboboxProps = {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  options: SearchableComboboxOption[];
  placeholder?: string;
  searchPlaceholder?: string;
  emptyMessage?: string;
  required?: boolean;
  error?: string;
  disabled?: boolean;
};

function matchesQuery(option: SearchableComboboxOption, query: string): boolean {
  if (!query) return true;
  const normalizedQuery = normalizeForSearch(query);
  return [option.label, option.value, ...(option.searchTerms ?? [])].some((term) =>
    normalizeForSearch(term).includes(normalizedQuery),
  );
}

/**
 * Accessible combobox with list autocomplete (WAI-ARIA APG pattern),
 * hand-built with semantic roles + aria-activedescendant rather than a
 * third-party library — see Ticket 5.2.1's report for why no dependency
 * was added. Supports both entry points required by the ticket: typing
 * to filter, and clicking the chevron to browse the full list.
 */
export function SearchableCombobox({
  id,
  label,
  value,
  onChange,
  options,
  placeholder = "Bitte wählen",
  searchPlaceholder = "Suchen…",
  emptyMessage = "Keine Treffer",
  required,
  error,
  disabled,
}: SearchableComboboxProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [highlightedIndex, setHighlightedIndex] = useState(0);

  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  const generatedId = useId();
  const inputId = id || generatedId;
  const listboxId = `${inputId}-listbox`;
  const errorId = `${inputId}-error`;

  const selectedOption = useMemo(
    () => options.find((option) => option.value === value),
    [options, value],
  );

  const filteredOptions = useMemo(
    () => options.filter((option) => matchesQuery(option, query)),
    [options, query],
  );

  // Closed: show the selected option's label (flag baked in — see
  // lib/data/countries.ts). Open: show whatever's been typed so far,
  // empty until the user types, since opening via the chevron should
  // browse everything, not pre-filter.
  const displayValue = isOpen ? query : (selectedOption?.label ?? "");

  useEffect(() => {
    if (!isOpen) return;
    function handlePointerDown(event: MouseEvent) {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setIsOpen(false);
        setQuery("");
      }
    }
    document.addEventListener("mousedown", handlePointerDown);
    return () => document.removeEventListener("mousedown", handlePointerDown);
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const activeItem = listRef.current?.children[highlightedIndex] as
      | HTMLElement
      | undefined;
    activeItem?.scrollIntoView({ block: "nearest" });
  }, [highlightedIndex, isOpen]);

  function openList() {
    if (disabled) return;
    setIsOpen(true);
    setQuery("");
    setHighlightedIndex(0);
  }

  function selectOption(option: SearchableComboboxOption) {
    onChange(option.value);
    setIsOpen(false);
    setQuery("");
    inputRef.current?.focus();
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (disabled) return;

    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (!isOpen) {
        openList();
        return;
      }
      setHighlightedIndex((index) =>
        Math.min(index + 1, filteredOptions.length - 1),
      );
      return;
    }

    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (!isOpen) {
        openList();
        return;
      }
      setHighlightedIndex((index) => Math.max(index - 1, 0));
      return;
    }

    if (event.key === "Enter") {
      if (!isOpen) return;
      event.preventDefault();
      const option = filteredOptions[highlightedIndex];
      if (option) selectOption(option);
      return;
    }

    if (event.key === "Escape") {
      if (!isOpen) return;
      event.preventDefault();
      setIsOpen(false);
      setQuery("");
      return;
    }

    // Deliberately no handling for Tab — leave native focus movement
    // alone so it never gets trapped inside the combobox.
  }

  const activeOptionId =
    isOpen && filteredOptions[highlightedIndex]
      ? `${inputId}-option-${highlightedIndex}`
      : undefined;

  return (
    <div className="flex flex-col gap-1.5" ref={rootRef}>
      <label htmlFor={inputId} className="text-sm font-medium text-brand-charcoal">
        {label}
        {required && (
          <span className="text-red-600" aria-hidden="true">
            {" "}
            *
          </span>
        )}
      </label>

      <div className="relative">
        <input
          ref={inputRef}
          id={inputId}
          role="combobox"
          aria-expanded={isOpen}
          aria-controls={listboxId}
          aria-activedescendant={activeOptionId}
          aria-autocomplete="list"
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : undefined}
          aria-required={required || undefined}
          autoComplete="off"
          disabled={disabled}
          placeholder={isOpen ? searchPlaceholder : placeholder}
          value={displayValue}
          onFocus={openList}
          onClick={openList}
          onBlur={() => {
            setIsOpen(false);
            setQuery("");
          }}
          onChange={(event) => {
            setIsOpen(true);
            setQuery(event.target.value);
            setHighlightedIndex(0);
          }}
          onKeyDown={handleKeyDown}
          className={clsx(
            "w-full rounded-lg border py-2.5 pl-4 pr-10 text-brand-charcoal outline-none transition focus:ring-2 focus:ring-brand-pink/30",
            error
              ? "border-red-400 focus:border-red-500"
              : "border-brand-border focus:border-brand-pink",
            disabled && "cursor-not-allowed bg-brand-bg-secondary text-brand-muted",
          )}
        />
        <button
          type="button"
          tabIndex={-1}
          disabled={disabled}
          // Clicking this button would otherwise blur the input first
          // (shifting focus to the button), which now closes the list —
          // prevent that default so toggling via the chevron works.
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            if (isOpen) {
              setIsOpen(false);
              setQuery("");
            } else {
              openList();
              inputRef.current?.focus();
            }
          }}
          aria-hidden="true"
          className="absolute right-3 top-1/2 -translate-y-1/2 text-brand-muted disabled:cursor-not-allowed"
        >
          <ChevronDown
            className={clsx("size-4 transition-transform", isOpen && "rotate-180")}
          />
        </button>

        {isOpen && (
          <ul
            ref={listRef}
            id={listboxId}
            role="listbox"
            aria-label={label}
            // Chromium makes scrollable overflow containers focusable by
            // default even with no explicit tabindex, which would add an
            // extra, non-interactive Tab stop here. The list is already
            // keyboard-navigable via the input (Arrow Up/Down +
            // scrollIntoView), so opt out of that default.
            tabIndex={-1}
            className="absolute z-10 mt-1 max-h-60 w-full overflow-auto rounded-lg border border-brand-border bg-white py-1 shadow-md"
          >
            {filteredOptions.length === 0 && (
              <li className="px-4 py-2 text-sm text-brand-muted">{emptyMessage}</li>
            )}
            {filteredOptions.map((option, index) => {
              const isSelected = option.value === value;
              const isHighlighted = index === highlightedIndex;
              return (
                <li
                  key={option.value}
                  id={`${inputId}-option-${index}`}
                  role="option"
                  aria-selected={isSelected}
                  onMouseEnter={() => setHighlightedIndex(index)}
                  onMouseDown={(event) => {
                    // Prevent the input from losing focus before we can
                    // process the selection.
                    event.preventDefault();
                  }}
                  onClick={() => selectOption(option)}
                  className={clsx(
                    "flex cursor-pointer items-center gap-2 px-4 py-2 text-sm",
                    isHighlighted && "bg-brand-pink/10",
                    isSelected && "font-semibold text-brand-charcoal",
                    !isSelected && "text-brand-charcoal",
                  )}
                >
                  {option.leadingContent}
                  <span className="min-w-0 flex-1 truncate">{option.label}</span>
                  {option.secondaryText && (
                    <span
                      aria-hidden="true"
                      className="shrink-0 pl-2 text-xs tabular-nums text-brand-muted"
                    >
                      {option.secondaryText}
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {error && (
        <p id={errorId} className="text-sm text-red-600">
          {error}
        </p>
      )}
    </div>
  );
}
