// Client-safe types and constants for the Belehrungen module (no
// server-only imports, so components and tests can use them freely).

export const BELEHRUNGEN_VIEWS = ["exportiert", "geschickt", "noch_offen", "abgegeben"] as const;
export type BelehrungenView = (typeof BELEHRUNGEN_VIEWS)[number];

/** Read-only monitoring tabs next to the cards (Einladungen, Wartet auf Mitarbeiter Status, Übertragungsfehler). */
export const BELEHRUNGEN_MONITOR_VIEWS = ["einladungen", "wartet_auf_mitarbeiter", "osh_fehler"] as const;
export type BelehrungenMonitorView = (typeof BELEHRUNGEN_MONITOR_VIEWS)[number];

export const BELEHRUNGEN_ALL_VIEWS = [...BELEHRUNGEN_VIEWS, ...BELEHRUNGEN_MONITOR_VIEWS] as const;
export type BelehrungenAnyView = BelehrungenView | BelehrungenMonitorView;

export function isMonitorView(view: BelehrungenAnyView): view is BelehrungenMonitorView {
  return (BELEHRUNGEN_MONITOR_VIEWS as readonly string[]).includes(view);
}

export const DEFAULT_BELEHRUNGEN_VIEW: BelehrungenView = "exportiert";
export const BELEHRUNGEN_PAGE_SIZE = 25;

/** Lohn shows the workflow statuses only: no Exportiert card or list (the exported directory stays in Office). */
export const LOHN_BELEHRUNGEN_VIEWS = ["geschickt", "noch_offen", "abgegeben"] as const satisfies readonly BelehrungenView[];
export const LOHN_DEFAULT_BELEHRUNGEN_VIEW: BelehrungenView = "geschickt";
/** Lohn card captions; the database status `noch_offen` is unchanged, only its Lohn label is "Offen". */
export const LOHN_BELEHRUNGEN_VIEW_LABELS: Record<BelehrungenView, string> = {
  exportiert: "Exportiert",
  geschickt: "Geschickt",
  noch_offen: "Offen",
  abgegeben: "Abgegeben",
};

/**
 * Office overview: the same three workflow cards as Lohn (Geschickt / Offen / Abgegeben). The Exportiert card and table are
 * gone from the overview; the underlying export data, history and applicant details are untouched. A stale
 * `?view=exportiert` link falls back to Geschickt.
 */
export const OFFICE_BELEHRUNGEN_VIEWS = LOHN_BELEHRUNGEN_VIEWS;
export const parseOfficeBelehrungenView = parseLohnBelehrungenView;

/** Lohn variant of parseBelehrungenAnyView: a missing or `exportiert` view falls back to Geschickt. */
export function parseLohnBelehrungenView(raw: string | string[] | undefined): BelehrungenAnyView {
  const view = parseBelehrungenAnyView(raw);
  return view === "exportiert" ? LOHN_DEFAULT_BELEHRUNGEN_VIEW : view;
}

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

export const BELEHRUNGEN_MONITOR_LABELS: Record<BelehrungenMonitorView, string> = {
  einladungen: "Einladungen",
  wartet_auf_mitarbeiter: "Wartet auf Mitarbeiter Status",
  osh_fehler: "Übertragungsfehler",
};

export const BELEHRUNGEN_MONITOR_EMPTY_STATES: Record<BelehrungenMonitorView, { title: string; description: string }> = {
  einladungen: {
    title: "Noch keine Einladung versendet",
    description: "Hier erscheint jede Einladung zur Belehrung mit Versandstatus, sobald ein Versand versucht wurde.",
  },
  wartet_auf_mitarbeiter: {
    title: "Niemand wartet auf die Mitarbeiter-Anlage",
    description:
      "Hier erscheinen Bewerber, die ihre Belehrungen abgegeben haben, deren Übertragung an zvoove aber auf die Anlage als Mitarbeiter wartet.",
  },
  osh_fehler: {
    title: "Keine Übertragungsfehler",
    description:
      "Hier erscheinen fehlgeschlagene Übertragungen, Datensätze zur manuellen Prüfung sowie fehlende oder ungültige Zuordnungen.",
  },
};

export type BelehrungenCounts = Record<BelehrungenView, number>;
export type BelehrungenMonitorCounts = Record<BelehrungenMonitorView, number>;
export type BelehrungenDashboardCounts = { counts: BelehrungenCounts; monitor: BelehrungenMonitorCounts };

/** Unknown, repeated or malformed `?view=` values fall back to the default view. */
export function parseBelehrungenView(raw: string | string[] | undefined): BelehrungenView {
  return typeof raw === "string" && (BELEHRUNGEN_VIEWS as readonly string[]).includes(raw)
    ? (raw as BelehrungenView)
    : DEFAULT_BELEHRUNGEN_VIEW;
}

/** Like parseBelehrungenView, but also accepts the three monitoring tabs. */
export function parseBelehrungenAnyView(raw: string | string[] | undefined): BelehrungenAnyView {
  return typeof raw === "string" && (BELEHRUNGEN_ALL_VIEWS as readonly string[]).includes(raw)
    ? (raw as BelehrungenAnyView)
    : DEFAULT_BELEHRUNGEN_VIEW;
}

/** Anything but a plain positive integer falls back to page 1. */
export function parseBelehrungenPage(raw: string | string[] | undefined): number {
  if (typeof raw !== "string" || !/^[1-9][0-9]{0,5}$/.test(raw)) {
    return 1;
  }
  return Number(raw);
}

export const OFFICE_BELEHRUNGEN_PATH = "/office/belehrungen";
export const LOHN_BELEHRUNGEN_PATH = "/lohn/belehrungen";

export function buildBelehrungenHref(
  view: BelehrungenAnyView,
  page: number = 1,
  basePath: string = OFFICE_BELEHRUNGEN_PATH,
): string {
  const params = new URLSearchParams();
  if (view !== DEFAULT_BELEHRUNGEN_VIEW) params.set("view", view);
  if (page > 1) params.set("page", String(page));
  const query = params.toString();
  return query ? `${basePath}?${query}` : basePath;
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

/** Closed vocabulary of the stored invitation status. */
export type BelehrungInvitationState = "pending" | "sent" | "failed" | "revoked";
export type BelehrungSendStatus = "claimed" | "sent" | "failed" | "unknown";

/** One row of the Einladungen tab: one invitation with its latest send. No email address, no token. */
export type BelehrungInvitationRow = {
  invitationId: string;
  applicantId: string;
  firstName: string | null;
  lastName: string | null;
  personalnummer: string;
  origin: "manual" | "automatic";
  invitationState: BelehrungInvitationState;
  attemptedAt: string;
  /** Set once the email provider accepted the message (or Office confirmed delivery after an unknown send). */
  sentAt: string | null;
  revokedAt: string | null;
  cycleNumber: number;
  sendKind: "initial" | "resend" | "reminder" | null;
  sendStatus: BelehrungSendStatus | null;
  /** A send that stays 'sent' because Office confirmed delivery by hand — not a provider acceptance. */
  sendResolved: boolean;
  errorCode: string | null;
};

export type OshTraining = "sicherheit" | "folgebelehrung";
export type OshLedgerStatus =
  | "pending"
  | "in_flight"
  | "exported"
  | "failed"
  | "reconciliation_required"
  /** Closed by an Administrator ("Manuell erledigt"). Terminal; never counted as transferred. */
  | "manually_resolved";

export type BelehrungWaitingReason = "candidate_not_converted" | "employee_not_resolved";

/** One row of the Wartet-auf-Mitarbeiter tab: one applicant, all of their pending OSH records. */
export type BelehrungWaitingRow = {
  applicantId: string;
  firstName: string | null;
  lastName: string | null;
  personalnummer: string;
  completedAt: string | null;
  reason: BelehrungWaitingReason;
  trainings: { training: OshTraining; status: OshLedgerStatus; validFrom: string; validTo: string }[];
};

export type BelehrungOshProblemReason =
  | "reconciliation_required"
  | "identity_changed"
  | "mapping_missing"
  | "mapping_invalid"
  | "blocked"
  | "export_failed";

/** Which transfer failed: the OSH date record, or the Belehrungsnachweis PDF (PE document). */
export type BelehrungTransferKind = "osh" | "completion";

/** One row of the Übertragungsfehler tab: one transfer record (OSH or completion document) that needs attention. */
export type BelehrungOshProblemRow = {
  kind: BelehrungTransferKind;
  exportId: string;
  applicantId: string;
  firstName: string | null;
  lastName: string | null;
  personalnummer: string;
  /** null for a completion document (it belongs to the whole submission, not one training). */
  training: OshTraining | null;
  /** Ledger status of the transfer (the completion ledger has more states; the table shows them by `reason`). */
  status: string;
  reason: BelehrungOshProblemReason;
  errorCode: string | null;
  attempts: number;
  /** The employee id of the last attempt no longer matches the applicant's current zvoove link. */
  identityMismatch: boolean;
  /**
   * Package 3's stored reason why a waiting record is not being written (a closed vocabulary), or null. Kept as
   * a plain string on purpose: an unknown value must still render (generic fallback), never fail the load.
   */
  blockReason: string | null;
  completedAt: string | null;
  validFrom: string | null;
  validTo: string | null;
};

export type BelehrungMonitorListResult<T> = {
  items: T[];
  totalCount: number;
  page: number;
  pageSize: number;
};

/**
 * Result of a monitoring-tab loader. A failed load is an explicit error state — never an empty list, which
 * would read as "no problems".
 */
export type BelehrungMonitorLoad<T> =
  | { status: "ok"; result: BelehrungMonitorListResult<T> }
  | { status: "error" };
