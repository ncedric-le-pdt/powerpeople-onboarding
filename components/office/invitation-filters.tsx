"use client";

import { useState, type ChangeEvent, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Search } from "lucide-react";
import { Select } from "@/components/ui/select";
import { INVITATION_CATEGORY_LABELS } from "@/lib/office/invitation-labels";
import {
  buildOfficeInvitationListHref,
  DEFAULT_INVITATION_VIEW,
  type InvitationCategory,
  type InvitationView,
  type OfficeInvitationListParams,
} from "@/lib/office/invitation-list-params";

const ALL_VALUE = "";

const CATEGORY_OPTIONS = [
  { value: ALL_VALUE, label: "Alle" },
  ...(Object.entries(INVITATION_CATEGORY_LABELS) as [InvitationCategory, string][]).map(([value, label]) => ({
    value,
    label,
  })),
];

const VIEW_OPTIONS: { value: InvitationView; label: string }[] = [
  { value: "active", label: "Aktiv" },
  { value: "not_required", label: "Nicht erforderlich" },
  { value: "all", label: "Alle" },
];

type InvitationFiltersProps = {
  current: OfficeInvitationListParams;
};

/**
 * Search commits on submit (never per keystroke); the status select
 * and the Anzeige/status selects apply immediately. All reset to page 1 and keep the other filters.
 */
export function InvitationFilters({ current }: InvitationFiltersProps) {
  const router = useRouter();
  const [search, setSearch] = useState(current.search ?? "");

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = search.trim();
    router.push(buildOfficeInvitationListHref({ search: trimmed || null, category: current.category, view: current.view }));
  }

  function handleCategoryChange(event: ChangeEvent<HTMLSelectElement>) {
    const value = event.target.value as InvitationCategory | "";
    router.push(buildOfficeInvitationListHref({ search: current.search, category: value || null, view: current.view }));
  }

  function handleViewChange(event: ChangeEvent<HTMLSelectElement>) {
    const value = event.target.value as InvitationView;
    router.push(buildOfficeInvitationListHref({ search: current.search, category: current.category, view: value }));
  }

  return (
    <div className="flex flex-col gap-4 sm:flex-row sm:flex-wrap sm:items-end">
      <form onSubmit={handleSubmit} role="search" className="flex flex-col gap-1.5 sm:w-96">
        <label htmlFor="invitation-search" className="text-sm font-medium text-brand-charcoal">
          Suche
        </label>
        <div className="flex gap-2">
          <input
            id="invitation-search"
            type="search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Name, E-Mail, Personalnr. oder zvoove-ID"
            className="w-full rounded-lg border border-brand-border px-4 py-2.5 text-brand-charcoal outline-none transition focus:border-brand-pink focus:ring-2 focus:ring-brand-pink/30"
          />
          <button
            type="submit"
            aria-label="Suchen"
            className="inline-flex items-center justify-center rounded-lg bg-white px-3 text-brand-charcoal ring-1 ring-inset ring-brand-border outline-none transition hover:bg-brand-bg-secondary focus-visible:ring-2 focus-visible:ring-brand-pink"
          >
            <Search className="size-4" aria-hidden="true" />
          </button>
        </div>
      </form>

      <div className="sm:w-56">
        <Select
          label="Status"
          value={current.category ?? ALL_VALUE}
          onChange={handleCategoryChange}
          options={CATEGORY_OPTIONS}
        />
      </div>

      <div className="sm:w-56">
        <Select
          label="Anzeige"
          value={current.view ?? DEFAULT_INVITATION_VIEW}
          onChange={handleViewChange}
          options={VIEW_OPTIONS}
        />
      </div>
    </div>
  );
}
