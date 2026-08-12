// This route segment's Suspense fallback while getOfficeDashboardSummary()
// resolves (Ticket 5.13.5) — same spinner treatment as the rest of the
// Office shell (see .../applicants/loading.tsx and
// .../applicants/[applicantId]/loading.tsx).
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
