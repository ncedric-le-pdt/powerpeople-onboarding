import type { ReactNode } from "react";
import { redirect } from "next/navigation";
import { LohnShell } from "@/components/lohn/lohn-shell";
import { verifyLohnSession } from "@/lib/lohn/session";
import { getLohnArchiveOverview } from "@/lib/lohn/archive-service";

// The authoritative gate for every route under /lohn except /lohn/login:
// authentication AND lohn_users membership, on every request. proxy.ts
// only redirects visitors with no session at all. An Office user (or any
// other authenticated account) without a lohn_users row is sent to the
// login page here. A thrown infrastructure failure is deliberately not
// caught — it propagates to app/lohn/error.tsx.
export default async function LohnDashboardLayout({ children }: { children: ReactNode }) {
  const session = await verifyLohnSession();

  if (!session.valid) {
    redirect("/lohn/login");
  }

  // Badge on Archiv: outstanding retention reviews of this branch. A convenience: a failure never takes Lohn down.
  let retentionReviewCount: number | null = null;
  try {
    retentionReviewCount = (await getLohnArchiveOverview(session.userId)).retentionTotal;
  } catch {
    retentionReviewCount = null;
  }

  return (
    <LohnShell fullName={session.fullName} branch={session.branch} retentionReviewCount={retentionReviewCount}>
      {children}
    </LohnShell>
  );
}
