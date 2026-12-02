import Link from "next/link";
import { clsx } from "clsx";
import { Card } from "@/components/ui/card";
import { HighlightedName, FindScope } from "@/components/office/find-in-table";
import { LohnRequirementActions } from "@/components/lohn/lohn-requirement-actions";
import { LohnReviewPagination } from "@/components/lohn/lohn-review-pagination";
import { LohnNoSearchResults, LohnSearchForm } from "@/components/lohn/lohn-search-form";
import { lohnApplicantHref } from "@/components/lohn/lohn-review-rows";
import { formatApplicantName, formatGermanDateTime } from "@/lib/office/applicant-labels";
import { DOCUMENT_REQUIREMENT_DEFINITIONS } from "@/lib/onboarding/document-requirements";
import {
  listLohnOutstandingRequirements,
  listLohnReviews,
  parseLohnListPage,
  parseLohnSearch,
  type LohnOutstandingItem,
  type LohnOutstandingList,
  type LohnOutstandingReason,
  type LohnReviewList,
} from "@/lib/lohn/review-service";
import { resolveLohnUser } from "@/lib/lohn/session";

export const NACHREICHUNG_PATH = "/lohn/recent";
const OFFEN_PAGE_PARAM = "offen";

const REASON_LABELS: Record<LohnOutstandingReason, { label: string; tone: string }> = {
  missing: { label: "Fehlt, noch nicht hochgeladen", tone: "bg-red-100 text-red-800" },
  requested: { label: "Nachreichung angefordert", tone: "bg-amber-100 text-amber-900" },
  rejected_by_office: { label: "Von Office abgelehnt, Ersatz fehlt", tone: "bg-red-100 text-red-800" },
  rejected_by_lohn: { label: "Von Lohn abgelehnt, Ersatz fehlt", tone: "bg-red-100 text-red-800" },
  awaiting_applicant: { label: "Informationsanfrage unbeantwortet", tone: "bg-sky-100 text-sky-900" },
};

function documentLabel(documentType: string | null): string {
  if (!documentType) return "Dokument";
  return DOCUMENT_REQUIREMENT_DEFINITIONS.find((d) => d.documentType === documentType)?.label ?? documentType;
}

export function requirementLabel(item: Pick<LohnOutstandingItem, "kind" | "documentType">): string {
  return item.kind === "information_request" ? "Informationsanfrage" : documentLabel(item.documentType);
}

/** Server component behind /lohn/recent: "Nachreichung offen" with its two tables. */
export async function LohnNachreichungPage({
  rawPage,
  rawOffenPage,
  rawSearch,
}: {
  rawPage: string | string[] | undefined;
  rawOffenPage: string | string[] | undefined;
  rawSearch: string | string[] | undefined;
}) {
  // Gates itself; the RPCs also resolve the caller's branch from lohn_users and fail closed for a non-Lohn id.
  const user = await resolveLohnUser();
  if (!user.valid) {
    return null;
  }
  const search = parseLohnSearch(rawSearch);
  const uploadedPage = parseLohnListPage(rawPage);
  const openPage = parseLohnListPage(rawOffenPage);
  const [uploaded, outstanding] = await Promise.all([
    listLohnReviews(user.userId, "recent", uploadedPage, undefined, search),
    listLohnOutstandingRequirements(user.userId, openPage, undefined, search),
  ]);
  return <LohnNachreichungView uploaded={uploaded} outstanding={outstanding} search={search} />;
}

function Section({
  testId,
  title,
  count,
  countLabel,
  description,
  accent,
  children,
}: {
  testId: string;
  title: string;
  count: string;
  countLabel: string;
  description: string;
  accent: string;
  children: React.ReactNode;
}) {
  return (
    <section aria-labelledby={`${testId}-heading`} data-testid={testId} className={clsx("flex flex-col gap-3 border-l-4 pl-4", accent)}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 id={`${testId}-heading`} className="text-lg font-semibold text-brand-charcoal">
          {title}
        </h2>
        <p className="text-sm font-medium text-brand-muted" data-testid={`${testId}-count`} aria-label={countLabel}>
          {count}
        </p>
      </div>
      <p className="text-sm text-brand-muted">{description}</p>
      {children}
    </section>
  );
}

const TH = "px-4 py-2.5 text-left text-xs font-semibold uppercase tracking-wide text-brand-muted";

export function LohnNachreichungView({
  uploaded,
  outstanding,
  search,
}: {
  uploaded: LohnReviewList;
  outstanding: LohnOutstandingList;
  search: string | null;
}) {
  const uploadedLabel = `${uploaded.totalCount} ${uploaded.totalCount === 1 ? "Bewerber:in" : "Bewerber:innen"}`;
  const outstandingLabel = `${outstanding.totalCount} ${outstanding.totalCount === 1 ? "offener Punkt" : "offene Punkte"} · ${outstanding.applicantCount} ${outstanding.applicantCount === 1 ? "Bewerber:in" : "Bewerber:innen"}`;

  return (
    <div className="flex flex-col gap-8">
      <div>
        <h1 className="text-xl font-semibold text-brand-charcoal">Nachreichung offen</h1>
        <p className="mt-1 text-sm text-brand-muted">
          Bereits von Lohn bearbeitete Bewerber:innen mit offener Nachreichung. Eine Person kann in beiden Tabellen stehen, wenn
          unterschiedliche Anforderungen in unterschiedlichem Zustand sind.
        </p>
      </div>

      <LohnSearchForm basePath={NACHREICHUNG_PATH} search={search} />

      <FindScope
        source="lohn-recent"
        endpoint="/api/lohn/find"
        basePath={NACHREICHUNG_PATH}
        page={uploaded.page}
        params={search ? { search } : {}}
        placeholder="In den Tabellen finden (Name oder Personalnummer)"
      >
        <Section
          testId="nachreichung-hochgeladen"
          title="Hochgeladen"
          count={uploadedLabel}
          countLabel={`Hochgeladen: ${uploadedLabel}`}
          description="Neue oder angeforderte Dokumente, die Lohn noch prüfen muss. Neueste zuerst."
          accent="border-brand-pink"
        >
          {uploaded.totalCount === 0 ? (
            <Card className="flex min-h-[110px] flex-col items-center justify-center p-6 text-center text-sm text-brand-muted">
              {search ? (
                <LohnNoSearchResults basePath={NACHREICHUNG_PATH} search={search} />
              ) : (
                "Keine hochgeladenen Dokumente zur Prüfung. Sobald eine Person Angefordertes nachreicht, erscheint sie hier."
              )}
            </Card>
          ) : (
            <Card className="flex flex-col overflow-hidden p-0">
              <div className="overflow-x-auto">
                <table className="w-full min-w-[34rem] border-collapse text-sm" aria-label="Hochgeladen">
                  <thead className="border-b border-brand-border bg-brand-bg-secondary/60">
                    <tr>
                      <th scope="col" className={TH}>Bewerber:in</th>
                      <th scope="col" className={TH}>Neue Dokumente</th>
                      <th scope="col" className={TH}>Zuletzt hochgeladen</th>
                      <th scope="col" className={clsx(TH, "text-right")}>Prüfen</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-brand-border">
                    {uploaded.items.map((item) => (
                      <tr key={item.applicantId} data-record-id={item.applicantId} className="align-top">
                        <td className="px-4 py-3">
                          <Link href={lohnApplicantHref(item.applicantId)} className="font-medium text-brand-charcoal underline-offset-2 hover:underline">
                            <HighlightedName text={formatApplicantName(item.firstName, item.lastName)} />
                          </Link>
                          {item.personalnummer ? (
                            <span className="block text-xs text-brand-muted">Personalnummer: {item.personalnummer}</span>
                          ) : null}
                        </td>
                        <td className="px-4 py-3">
                          <span
                            data-testid="lohn-new-documents-badge"
                            className="whitespace-nowrap rounded-full bg-brand-pink/10 px-2.5 py-0.5 text-xs font-semibold text-brand-pink ring-1 ring-inset ring-brand-pink/30"
                          >
                            {item.newDocumentCount === 1 ? "1 neues Dokument" : `${item.newDocumentCount} neue Dokumente`}
                          </span>
                        </td>
                        <td className="whitespace-nowrap px-4 py-3 text-brand-muted">{formatGermanDateTime(item.activityAt)}</td>
                        <td className="px-4 py-3 text-right">
                          <Link href={lohnApplicantHref(item.applicantId)} className="font-semibold text-brand-pink underline-offset-2 hover:underline">
                            Bewerber:in öffnen
                          </Link>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <LohnReviewPagination
                basePath={NACHREICHUNG_PATH}
                page={uploaded.page}
                totalCount={uploaded.totalCount}
                pageSize={uploaded.pageSize}
                search={search}
                preserve={outstanding.page > 1 ? { [OFFEN_PAGE_PARAM]: String(outstanding.page) } : undefined}
              />
            </Card>
          )}
        </Section>

        <Section
          testId="nachreichung-offen"
          title="Noch nicht hochgeladen"
          count={outstandingLabel}
          countLabel={`Noch nicht hochgeladen: ${outstandingLabel}`}
          description="Angeforderte, fehlende oder abgelehnte Dokumente und unbeantwortete Informationsanfragen. Neueste Anforderung zuerst."
          accent="border-amber-400"
        >
          {outstanding.totalCount === 0 ? (
            <Card className="flex min-h-[110px] flex-col items-center justify-center p-6 text-center text-sm text-brand-muted">
              {search ? (
                <LohnNoSearchResults basePath={NACHREICHUNG_PATH} search={search} />
              ) : (
                "Nichts offen: Es fehlen keine Dokumente oder Antworten."
              )}
            </Card>
          ) : (
            <Card className="flex flex-col overflow-hidden p-0">
              <div className="overflow-x-auto">
                <table className="w-full min-w-[46rem] border-collapse text-sm" aria-label="Noch nicht hochgeladen">
                  <thead className="border-b border-brand-border bg-brand-bg-secondary/60">
                    <tr>
                      <th scope="col" className={TH}>Bewerber:in</th>
                      <th scope="col" className={TH}>Offene Anforderung</th>
                      <th scope="col" className={TH}>Status</th>
                      <th scope="col" className={TH}>Angefordert</th>
                      <th scope="col" className={TH}>Aktion</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-brand-border">
                    {outstanding.items.map((item) => {
                      const reason = REASON_LABELS[item.reason];
                      const label = requirementLabel(item);
                      return (
                        <tr
                          key={`${item.applicantId}:${item.requirementId ?? item.requestId}`}
                          data-record-id={item.applicantId}
                          data-testid="outstanding-row"
                          className="align-top"
                        >
                          <td className="px-4 py-3">
                            <Link href={lohnApplicantHref(item.applicantId)} className="font-medium text-brand-charcoal underline-offset-2 hover:underline">
                              <HighlightedName text={formatApplicantName(item.firstName, item.lastName)} />
                            </Link>
                            {item.personalnummer ? (
                              <span className="block text-xs text-brand-muted">Personalnummer: {item.personalnummer}</span>
                            ) : null}
                          </td>
                          <td className="px-4 py-3 text-brand-charcoal">
                            <span className="font-medium">{label}</span>
                            {item.message ? <span className="mt-0.5 block max-w-xs text-xs text-brand-muted">„{item.message}“</span> : null}
                          </td>
                          <td className="px-4 py-3">
                            <span className={clsx("inline-block rounded-full px-2.5 py-0.5 text-xs font-semibold", reason.tone)}>{reason.label}</span>
                            {item.notificationFailed ? (
                              <span className="mt-1 block text-xs font-medium text-red-700">E-Mail nicht zugestellt</span>
                            ) : null}
                          </td>
                          <td className="whitespace-nowrap px-4 py-3 text-brand-muted">{formatGermanDateTime(item.since)}</td>
                          <td className="px-4 py-3">
                            <LohnRequirementActions
                              applicantId={item.applicantId}
                              requirementId={item.requirementId}
                              requestId={item.requestId}
                              requirementLabel={`${formatApplicantName(item.firstName, item.lastName)}, ${label}`}
                            />
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <LohnReviewPagination
                basePath={NACHREICHUNG_PATH}
                page={outstanding.page}
                totalCount={outstanding.totalCount}
                pageSize={outstanding.pageSize}
                search={search}
                pageParam={OFFEN_PAGE_PARAM}
                preserve={uploaded.page > 1 ? { page: String(uploaded.page) } : undefined}
              />
            </Card>
          )}
        </Section>
      </FindScope>
    </div>
  );
}
