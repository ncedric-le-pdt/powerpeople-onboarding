"use client";

import { createContext, useContext, useState, type ReactNode } from "react";
import { useSearchParams } from "next/navigation";

type Notice = { message: string; query: string };
type InvitationNoticeContextValue = { show: (message: string) => void; message: string | null };

const InvitationNoticeContext = createContext<InvitationNoticeContextValue | null>(null);

/**
 * Holds a one-off success message above the Einladungen list. It lives
 * outside the table because marking a record "nicht erforderlich" removes
 * it from the default (Aktiv) list on refresh — possibly emptying the page
 * and unmounting the table — and the confirmation must survive that. A
 * message belongs to the filter/page it was shown on; navigating to
 * another one drops it.
 */
export function InvitationNoticeProvider({ children }: { children: ReactNode }) {
  const query = useSearchParams().toString();
  const [notice, setNotice] = useState<Notice | null>(null);
  const message = notice && notice.query === query ? notice.message : null;

  return (
    <InvitationNoticeContext.Provider value={{ show: (text) => setNotice({ message: text, query }), message }}>
      {children}
    </InvitationNoticeContext.Provider>
  );
}

export function useInvitationNotice(): InvitationNoticeContextValue {
  const context = useContext(InvitationNoticeContext);
  if (!context) throw new Error("useInvitationNotice must be used inside InvitationNoticeProvider");
  return context;
}

export function InvitationNoticeBanner() {
  const { message } = useInvitationNotice();
  if (!message) return null;
  return (
    <p className="rounded-lg bg-emerald-50 px-4 py-3 text-sm text-emerald-800 ring-1 ring-inset ring-emerald-200" role="status">
      {message}
    </p>
  );
}
