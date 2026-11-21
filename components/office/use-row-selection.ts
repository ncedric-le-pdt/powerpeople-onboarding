"use client";

import { useCallback, useMemo, useState } from "react";

export type RowSelection = {
  /** Selected ids, always a subset of the ids currently rendered (stale ids are dropped when the page changes). */
  selectedIds: string[];
  count: number;
  allSelected: boolean;
  someSelected: boolean;
  isSelected: (id: string) => boolean;
  toggle: (id: string) => void;
  /** Select every row of the current page, or clear them when all are already selected. */
  toggleAll: () => void;
  clear: () => void;
};

/**
 * Row selection for a paged Office table. The selection can only ever contain ids that the server rendered
 * for this page, which the database already scoped to the Office branch and to the view's eligibility rule;
 * it never accepts arbitrary ids. It is generic on purpose: a future, separately authorized bulk workflow
 * (for example the Löschprüfung deletion) reads `selectedIds` from here and re-validates them on the server,
 * so the selection system does not need to be rebuilt.
 */
export function useRowSelection(ids: readonly string[]): RowSelection {
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());

  // Only ids that are on the current page count: a page or filter change cannot leave stale selections behind.
  const selected = useMemo(() => new Set(ids.filter((id) => chosen.has(id))), [ids, chosen]);
  const count = selected.size;
  const allSelected = ids.length > 0 && count === ids.length;

  const toggle = useCallback((id: string) => {
    setChosen((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const toggleAll = useCallback(() => {
    setChosen(allSelected ? new Set() : new Set(ids));
  }, [allSelected, ids]);

  const clear = useCallback(() => setChosen(new Set()), []);

  return {
    selectedIds: ids.filter((id) => selected.has(id)),
    count,
    allSelected,
    someSelected: count > 0 && !allSelected,
    isSelected: (id) => selected.has(id),
    toggle,
    toggleAll,
    clear,
  };
}
