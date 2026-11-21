import type { ReactNode } from "react";
import { redirect } from "next/navigation";
import { OfficeShell } from "@/components/office/office-shell";
import { verifyOfficeSession } from "@/lib/office/session";
import { getArchiveOverview } from "@/lib/office/archive-service";

// The real, authoritative gate for every route under /office except
// /office/login. proxy.ts only performs an optimistic redirect for a
// completely unauthenticated visitor (no valid Supabase session at all);
// it never checks office_users membership. This layout is what actually
// enforces both authentication and authorization, on every request —
// not just once at login (see lib/office/session.ts's own comment for
// why a session can become unauthorized between logins).
//
// A thrown infrastructure failure from verifyOfficeSession() (Auth
// service error, office_users query failure) is deliberately NOT caught
// here — it propagates to app/office/error.tsx, one segment up (see that
// file and app/office/layout.tsx for why it can't live in this segment).
export default async function OfficeDashboardLayout({
  children,
}: {
  children: ReactNode;
}) {
  const session = await verifyOfficeSession();

  if (!session.valid) {
    redirect("/office/login");
  }

  // Badge on Archiv: outstanding retention reviews of this branch, read once per request (no polling).
  // It is a convenience: a failure must never take the Office area down.
  let retentionReviewCount: number | null = null;
  try {
    retentionReviewCount = (await getArchiveOverview(session.branch)).retentionTotal;
  } catch {
    retentionReviewCount = null;
  }

  return (
    <OfficeShell fullName={session.fullName} branch={session.branch} retentionReviewCount={retentionReviewCount}>
      {children}
    </OfficeShell>
  );
}
