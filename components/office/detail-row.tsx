type DetailRowProps = {
  label: string;
  value: string;
};

// Caller wraps a list of these in a single <dl> — this component only
// renders the <dt>/<dd> pair so multiple rows share one semantic list.
// Same layout convention as components/onboarding/review-row.tsx (the
// applicant-facing equivalent) — stacked label-then-value below lg,
// side-by-side from lg (1024px+) once there's room for both columns.
export function DetailRow({ label, value }: DetailRowProps) {
  return (
    <div className="flex flex-col gap-0.5 py-1.5 lg:flex-row lg:gap-4">
      <dt className="text-sm text-brand-muted lg:w-56 lg:shrink-0">{label}</dt>
      <dd className="min-w-0 break-words text-sm text-brand-charcoal">{value}</dd>
    </div>
  );
}
