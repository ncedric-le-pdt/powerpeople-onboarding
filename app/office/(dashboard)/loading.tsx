// This ticket's page.tsx has no async data fetching, so this rarely (if
// ever) becomes visible yet — it's the Suspense fallback for this route
// segment, ready for the moment a later ticket adds real async dashboard
// content.
export default function OfficeDashboardLoading() {
  return (
    <div className="flex min-h-[240px] items-center justify-center">
      <div
        className="size-8 animate-spin rounded-full border-2 border-brand-border border-t-brand-pink"
        role="status"
        aria-label="Lädt…"
      />
    </div>
  );
}
