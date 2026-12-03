import Link from "next/link";
import type { ReactNode } from "react";
import { Card } from "@/components/ui/card";
import { BelehrungenPagination } from "@/components/office/belehrungen-pagination";
import { ResolveTransferErrorButton } from "@/components/belehrungen/resolve-transfer-error-button";
import { completionExportDetail, type CompletionExportLedgerStatus } from "@/lib/office/belehrung-completion-export-labels";
import { formatApplicantName, formatGermanDate, formatGermanDateTime } from "@/lib/office/applicant-labels";
import {
  INVITATION_STATE_LABELS,
  ORIGIN_LABELS,
  OSH_PROBLEM_LABELS,
  COMPLETION_PROBLEM_ACTIONS,
  OSH_STATUS_LABELS,
  TRAINING_LABELS,
  WAITING_REASON_LABELS,
  describeInvitationError,
  describeOshBlockReason,
  describeOshErrorCode,
  describeProviderSend,
  isIdentityRelated,
} from "@/lib/belehrungen/monitor-labels";
import {
  BELEHRUNGEN_MONITOR_EMPTY_STATES,
  BELEHRUNGEN_MONITOR_LABELS,
  type BelehrungInvitationRow,
  type BelehrungMonitorLoad,
  type BelehrungMonitorListResult,
  type BelehrungenMonitorView,
  type BelehrungOshProblemRow,
  type BelehrungWaitingRow,
} from "@/lib/office/belehrungen-types";

// Tables for the three monitoring tabs, shared by Office and Lohn. Read-only, with one exception: the
// Übertragungsfehler table shows "Erledigt" when `canResolve` is set (Office Administrators only; Lohn never).
// No retry, no mapping edit, no export trigger. `detailBasePath` makes the name a link (Office only).

type Linkable = { detailBasePath?: string };

function NameCell({
  applicantId,
  firstName,
  lastName,
  detailBasePath,
}: { applicantId: string; firstName: string | null; lastName: string | null } & Linkable) {
  const name = formatApplicantName(firstName, lastName);
  if (!detailBasePath) return <span className="font-medium text-brand-charcoal">{name}</span>;
  return (
    <Link href={`${detailBasePath}/${applicantId}`} className="font-medium text-brand-charcoal hover:text-brand-pink">
      {name}
    </Link>
  );
}

const th = "px-4 py-3 font-medium sm:px-5";
const td = "px-4 py-3 align-top sm:px-5";
const headRow = "border-b border-brand-border text-xs uppercase tracking-wide text-brand-muted";

function InvitationsTable({ items, detailBasePath }: { items: BelehrungInvitationRow[] } & Linkable) {
  return (
    <table className="w-full text-left text-sm" data-testid="monitor-table-einladungen">
      <thead>
        <tr className={headRow}>
          <th scope="col" className={th}>Bewerber</th>
          <th scope="col" className={th}>Einladung versendet</th>
          <th scope="col" className={th}>Herkunft</th>
          <th scope="col" className={th}>Status beim E-Mail-Anbieter</th>
          <th scope="col" className={th}>Zustand der Einladung</th>
          <th scope="col" className={th}>Fehlerinformation</th>
        </tr>
      </thead>
      <tbody className="divide-y divide-brand-border">
        {items.map((row) => (
          <tr key={row.invitationId} data-testid="monitor-row" data-invitation-state={row.invitationState}>
            <td className={td}>
              <NameCell {...row} detailBasePath={detailBasePath} />
              <div className="text-xs text-brand-muted">{row.personalnummer}</div>
            </td>
            <td className={`${td} text-brand-muted`}>
              {row.sentAt ? formatGermanDateTime(row.sentAt) : `Nicht angenommen (Versuch ${formatGermanDateTime(row.attemptedAt)})`}
            </td>
            <td className={`${td} text-brand-charcoal`}>{ORIGIN_LABELS[row.origin]}</td>
            <td className={`${td} text-brand-charcoal`} data-testid="provider-status">{describeProviderSend(row)}</td>
            <td className={`${td} text-brand-charcoal`}>{INVITATION_STATE_LABELS[row.invitationState]}</td>
            <td className={`${td} text-brand-muted`}>{describeInvitationError(row.errorCode) ?? "–"}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function WaitingTable({ items, detailBasePath }: { items: BelehrungWaitingRow[] } & Linkable) {
  return (
    <table className="w-full text-left text-sm" data-testid="monitor-table-wartet_auf_mitarbeiter">
      <thead>
        <tr className={headRow}>
          <th scope="col" className={th}>Bewerber</th>
          <th scope="col" className={th}>Belehrungen abgegeben</th>
          <th scope="col" className={th}>Belehrung / OSH-Status</th>
          <th scope="col" className={th}>Grund des Wartens</th>
        </tr>
      </thead>
      <tbody className="divide-y divide-brand-border">
        {items.map((row) => (
          <tr key={row.applicantId} data-testid="monitor-row">
            <td className={td}>
              <NameCell {...row} detailBasePath={detailBasePath} />
              <div className="text-xs text-brand-muted">{row.personalnummer}</div>
            </td>
            <td className={`${td} text-brand-muted`}>{formatGermanDateTime(row.completedAt)}</td>
            <td className={td}>
              <ul className="flex flex-col gap-1">
                {row.trainings.map((t) => (
                  <li key={t.training} className="text-brand-charcoal">
                    {TRAINING_LABELS[t.training]}: <span className="text-brand-muted">{OSH_STATUS_LABELS[t.status]}</span>
                    <span className="block text-xs text-brand-muted">
                      Gültig {formatGermanDate(t.validFrom)} bis {formatGermanDate(t.validTo)}
                    </span>
                  </li>
                ))}
              </ul>
            </td>
            <td className={`${td} text-brand-muted`}>{WAITING_REASON_LABELS[row.reason]}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function OshProblemsTable({
  items,
  detailBasePath,
  canResolve = false,
}: { items: BelehrungOshProblemRow[]; canResolve?: boolean } & Linkable) {
  return (
    <table className="w-full text-left text-sm" data-testid="monitor-table-osh_fehler">
      <thead>
        <tr className={headRow}>
          <th scope="col" className={th}>Bewerber</th>
          <th scope="col" className={th}>Typ</th>
          <th scope="col" className={th}>Belehrung</th>
          <th scope="col" className={th}>Problem</th>
          <th scope="col" className={th}>Was ist zu tun?</th>
          {canResolve && <th scope="col" className={th}>Aktion</th>}
        </tr>
      </thead>
      <tbody className="divide-y divide-brand-border">
        {items.map((row) => {
          const label = OSH_PROBLEM_LABELS[row.reason];
          const isCompletion = row.kind === "completion";
          const detail = isCompletion
            ? completionExportDetail({
                status: row.status as CompletionExportLedgerStatus,
                blockReason: row.blockReason,
                lastErrorCode: row.errorCode,
              })
            : describeOshErrorCode(row.errorCode);
          const block = isCompletion ? null : describeOshBlockReason(row.blockReason);
          const subject = formatApplicantName(row.firstName, row.lastName);
          return (
            <tr key={`${row.kind}-${row.exportId}`} data-testid="monitor-row" data-reason={row.reason} data-kind={row.kind}>
              <td className={td}>
                <NameCell {...row} detailBasePath={detailBasePath} />
                <div className="text-xs text-brand-muted">{row.personalnummer}</div>
              </td>
              <td className={`${td} text-brand-charcoal`} data-testid="transfer-kind">
                {isCompletion ? "Belehrungsnachweis (PDF)" : "OSH-Termine"}
              </td>
              <td className={`${td} text-brand-charcoal`}>
                {isCompletion || row.training === null ? (
                  "Nachweis"
                ) : (
                  <>
                    {TRAINING_LABELS[row.training]}
                    {row.validFrom && row.validTo && (
                      <span className="block text-xs text-brand-muted">
                        Gültig {formatGermanDate(row.validFrom)} bis {formatGermanDate(row.validTo)}
                      </span>
                    )}
                  </>
                )}
              </td>
              <td className={td}>
                <span className="font-medium text-amber-900">{label.title}</span>
                {isIdentityRelated(row) && (
                  <span className="ml-2 inline-block rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-900">
                    Identität
                  </span>
                )}
                <span className="block text-xs text-brand-muted">
                  {row.reason === "blocked"
                    ? "Nicht übertragen"
                    : isCompletion
                      ? "Übertragung fehlgeschlagen"
                      : OSH_STATUS_LABELS[row.status as keyof typeof OSH_STATUS_LABELS]}
                  {row.attempts > 0 ? ` · ${row.attempts} Versuch${row.attempts === 1 ? "" : "e"}` : ""}
                </span>
              </td>
              <td className={`${td} text-brand-muted`}>
                {isCompletion ? (COMPLETION_PROBLEM_ACTIONS[row.reason] ?? label.action) : label.action}
                {detail && <span className="mt-1 block">{detail}</span>}
                {block && (
                  <span className="mt-1 block text-amber-900" data-testid="osh-block-reason" data-kind={block.kind}>
                    {block.message}
                  </span>
                )}
              </td>
              {canResolve && (
                <td className={td}>
                  <ResolveTransferErrorButton kind={row.kind} exportId={row.exportId} subject={subject} />
                </td>
              )}
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

type SectionProps<T> = {
  view: BelehrungenMonitorView;
  load: BelehrungMonitorLoad<T>;
  basePath: string;
} & Linkable;

function Section<T>({
  view,
  load,
  basePath,
  render,
  note,
}: SectionProps<T> & { render: (result: BelehrungMonitorListResult<T>) => ReactNode; note?: string }) {
  const empty = BELEHRUNGEN_MONITOR_EMPTY_STATES[view];
  return (
    <section aria-label={BELEHRUNGEN_MONITOR_LABELS[view]} className="flex flex-col gap-3">
      <h2 className="text-base font-semibold text-brand-charcoal">{BELEHRUNGEN_MONITOR_LABELS[view]}</h2>
      {note && load.status === "ok" && (
        <p className="text-sm text-brand-muted" data-testid="monitor-note">
          {note}
        </p>
      )}
      {load.status === "error" ? (
        <Card className="flex flex-col gap-1 border-red-200 bg-red-50 p-4" data-testid="monitor-error">
          <p role="alert" className="text-sm font-medium text-red-700">
            {BELEHRUNGEN_MONITOR_LABELS[view]} konnte nicht geladen werden.
          </p>
          <p className="text-sm text-red-700">
            Das ist kein leeres Ergebnis: Die Daten sind derzeit nicht verfügbar. Bitte laden Sie die Seite neu; besteht
            das Problem weiter, informieren Sie die Systemadministration.
          </p>
        </Card>
      ) : load.result.totalCount === 0 ? (
        <Card className="flex min-h-[160px] flex-col items-center justify-center gap-2 text-center">
          <h3 className="text-base font-semibold text-brand-charcoal">{empty.title}</h3>
          <p className="max-w-sm text-sm text-brand-muted">{empty.description}</p>
        </Card>
      ) : (
        <Card className="overflow-hidden p-0">
          <div className="overflow-x-auto">{render(load.result)}</div>
          <BelehrungenPagination
            view={view}
            page={load.result.page}
            totalCount={load.result.totalCount}
            pageSize={load.result.pageSize}
            basePath={basePath}
          />
        </Card>
      )}
    </section>
  );
}

export function InvitationsSection(props: SectionProps<BelehrungInvitationRow>) {
  return <Section {...props} render={(r) => <InvitationsTable items={r.items} detailBasePath={props.detailBasePath} />} />;
}

export function WaitingSection(props: SectionProps<BelehrungWaitingRow>) {
  return (
    <Section
      {...props}
      note="Mitarbeiterstatus laut letzter zvoove-Synchronisierung."
      render={(r) => <WaitingTable items={r.items} detailBasePath={props.detailBasePath} />}
    />
  );
}

export function OshProblemsSection(props: SectionProps<BelehrungOshProblemRow> & { canResolve?: boolean }) {
  return (
    <Section
      {...props}
      render={(r) => <OshProblemsTable items={r.items} detailBasePath={props.detailBasePath} canResolve={props.canResolve} />}
    />
  );
}
