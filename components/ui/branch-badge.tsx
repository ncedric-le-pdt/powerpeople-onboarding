import type { Branch } from "@/lib/data/branches";

type BranchBadgeProps = {
  branch: Branch;
};

// Purely informational: shows which branch the signed-in Office/Lohn
// user is assigned to. The value is passed down from the server-verified
// session (office_users / lohn_users); this component has no interaction
// and cannot change the user's branch or authorization.
export function BranchBadge({ branch }: BranchBadgeProps) {
  return (
    <span
      data-testid="branch-badge"
      className="rounded-full bg-brand-bg-secondary px-2.5 py-0.5 text-xs font-medium text-brand-muted"
    >
      {branch}
    </span>
  );
}
