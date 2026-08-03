type ReviewRowProps = {
  label: string;
  value: string;
};

// Caller wraps a list of these in a single <dl> — this component only
// renders the <dt>/<dd> pair so multiple rows share one semantic list.
//
// The side-by-side layout only activates at lg (1024px+), not sm: the
// step sidebar (OnboardingStepList) already claims a fixed 300px from
// md (768px) onward, so a sm:-triggered fixed-width dt column left too
// little room for dd between 768–1023px and forced the value into a
// one-character-per-line squeeze. Stacked label-then-value is always
// readable at any width, so it's the safe default until there's
// actually room for both columns.
export function ReviewRow({ label, value }: ReviewRowProps) {
  return (
    <div className="flex flex-col gap-0.5 py-1.5 lg:flex-row lg:gap-4">
      <dt className="text-sm text-brand-muted lg:w-56 lg:shrink-0">{label}</dt>
      <dd className="min-w-0 break-words text-sm text-brand-charcoal">{value}</dd>
    </div>
  );
}
