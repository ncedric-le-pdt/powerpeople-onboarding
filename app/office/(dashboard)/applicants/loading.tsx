// Same spinner treatment as app/office/(dashboard)/loading.tsx — this
// route segment's own Suspense fallback while listOfficeApplicants()
// resolves, shown consistently with the rest of the Office shell.
export default function OfficeApplicantsLoading() {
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
