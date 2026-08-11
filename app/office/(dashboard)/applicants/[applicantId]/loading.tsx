// Same spinner treatment as the rest of the Office shell (see
// app/office/(dashboard)/loading.tsx and .../applicants/loading.tsx) —
// this route segment's own Suspense fallback while
// getOfficeApplicantDetail() resolves.
export default function OfficeApplicantDetailLoading() {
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
