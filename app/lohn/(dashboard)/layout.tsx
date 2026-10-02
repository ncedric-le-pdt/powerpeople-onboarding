import type { ReactNode } from "react";
import { redirect } from "next/navigation";
import { LohnShell } from "@/components/lohn/lohn-shell";
import { verifyLohnSession } from "@/lib/lohn/session";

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

  return (
    <LohnShell fullName={session.fullName} branch={session.branch}>
      {children}
    </LohnShell>
  );
}
