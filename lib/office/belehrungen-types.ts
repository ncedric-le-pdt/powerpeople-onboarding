// Client-safe types and constants for the Belehrungen module (no
// server-only imports, so components and tests can use them freely).

export const BELEHRUNGEN_VIEWS = ["exportiert", "geschickt", "noch_offen", "abgegeben"] as const;
export type BelehrungenView = (typeof BELEHRUNGEN_VIEWS)[number];

export const DEFAULT_BELEHRUNGEN_VIEW: BelehrungenView = "exportiert";
export const BELEHRUNGEN_PAGE_SIZE = 25;

export const BELEHRUNGEN_VIEW_LABELS: Record<BelehrungenView, string> = {
  exportiert: "Exportiert",
  geschickt: "Geschickt",
  noch_offen: "Noch offen",
  abgegeben: "Abgegeben",
};

export const BELEHRUNGEN_VIEW_EMPTY_STATES: Record<BelehrungenView, { title: string; description: string }> = {
  exportiert: {
    title: "Noch kein Mitarbeiter exportiert",
    description: "Sobald ein Mitarbeiter erfolgreich nach zvoove exportiert wurde, erscheint er hier.",
  },
  geschickt: {
    title: "Noch keine Belehrung verschickt",
    description: "Hier erscheinen Mitarbeiter, deren Einladung zur Belehrung verschickt wurde.",
  },
  noch_offen: {
    title: "Keine offenen Belehrungen",
    description: "Hier erscheinen Mitarbeiter, die ihre Belehrung begonnen, aber noch nicht abgegeben haben.",
  },
  abgegeben: {
    title: "Noch keine Belehrung abgegeben",
    description: "Hier erscheinen Mitarbeiter, die ihre Belehrung vollständig abgegeben haben.",
  },
};

export type BelehrungenCounts = Record<BelehrungenView, number>;

/** Unknown, repeated or malformed `?view=` values fall back to the default view. */
export function parseBelehrungenView(raw: string | string[] | undefined): BelehrungenView {
  return typeof raw === "string" && (BELEHRUNGEN_VIEWS as readonly string[]).includes(raw)
    ? (raw as BelehrungenView)
    : DEFAULT_BELEHRUNGEN_VIEW;
}

/** Anything but a plain positive integer falls back to page 1. */
export function parseBelehrungenPage(raw: string | string[] | undefined): number {
  if (typeof raw !== "string" || !/^[1-9][0-9]{0,5}$/.test(raw)) {
    return 1;
  }
  return Number(raw);
}

export function buildBelehrungenHref(view: BelehrungenView, page: number = 1): string {
  const params = new URLSearchParams();
  if (view !== DEFAULT_BELEHRUNGEN_VIEW) params.set("view", view);
  if (page > 1) params.set("page", String(page));
  const query = params.toString();
  return query ? `/office/belehrungen?${query}` : "/office/belehrungen";
}

export type OfficeBelehrungListItem = {
  applicantId: string;
  firstName: string | null;
  lastName: string | null;
  personalnummer: string;
  exportedAt: string;
  /** null while the employee has no Belehrungen cycle yet (always, until the invitation workflow ships). */
  cycleStatus: "pending" | "invited" | "in_progress" | "submitted" | null;
  invitedAt: string | null;
  folgebelehrungCompletedAt: string | null;
  sicherheitsbelehrungCompletedAt: string | null;
  submittedAt: string | null;
  nextRenewalDueOn: string | null;
  /** First qualifying export before the go-live cutoff (or no cutoff yet): the paper Belehrung was signed already. */
  isHistorical: boolean;
};

export type OfficeBelehrungListResult = {
  items: OfficeBelehrungListItem[];
  totalCount: number;
  page: number;
  pageSize: number;
};

export type OfficeBelehrungEmployee = {
  applicantId: string;
  firstName: string | null;
  lastName: string | null;
  personalnummer: string;
  email: string | null;
  phone: string | null;
};

/** Read-only completion record of the employee's current cycle (B3). Timestamps and versions only. */
export type OfficeBelehrungStageProgress = {
  stage: "sicherheit" | "folgebelehrung";
  videoVersion: number;
  questionSetVersion: number;
  videoStartedAt: string | null;
  /** Playback reached the end after having been started — not proof of viewing. */
  videoEndedAt: string | null;
  passedAt: string | null;
  attemptCount: number;
  renewalDueOn: string | null;
};

export type OfficeBelehrungProgress = {
  cycleStatus: "pending" | "invited" | "in_progress" | "submitted" | null;
  submittedAt: string | null;
  confirmationTextVersion: string | null;
  stages: OfficeBelehrungStageProgress[];
};
