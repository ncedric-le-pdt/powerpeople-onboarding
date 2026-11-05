"use client";

import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import type { OfficeInformationRequestSnapshot } from "@/lib/office/information-request-snapshot";
import type { OfficeTransitionedWorkflowState } from "@/lib/office/applicant-workflow-service";

/**
 * The applicant's request history, shared by the places that change it (the
 * "Informationen anfordern" dialog in the Prüfstatus card, and the request
 * section's own buttons) and the section that shows it. Server Actions return
 * the history as it is right after the change; `publish` stores it and the
 * newest snapshot (by the time it was read) wins over the server-rendered one,
 * so a router refresh that arrives late with older data never moves the list
 * backwards. Without a provider (component tests, other pages) publish is a
 * no-op.
 */
type ExternalTransition = { id: number; workflow: OfficeTransitionedWorkflowState };

type InformationRequestsStateValue = {
  snapshot: OfficeInformationRequestSnapshot | null;
  publish: (snapshot: OfficeInformationRequestSnapshot | null | undefined) => void;
  /**
   * A request created from the request section can move the Prüfstatus
   * (new/supplied -> missing_info_requested). The Prüfstatus card learns of
   * it here; a request created from the card itself reports through the
   * card's own onTransitioned and never through this.
   */
  externalTransition: ExternalTransition | null;
  reportExternalTransition: (workflow: OfficeTransitionedWorkflowState) => void;
};

const NOOP_VALUE: InformationRequestsStateValue = {
  snapshot: null,
  publish: () => {},
  externalTransition: null,
  reportExternalTransition: () => {},
};

const InformationRequestsStateContext = createContext<InformationRequestsStateValue>(NOOP_VALUE);

export function InformationRequestsStateProvider({
  initial,
  children,
}: {
  initial: OfficeInformationRequestSnapshot;
  children: ReactNode;
}) {
  const [published, setPublished] = useState<OfficeInformationRequestSnapshot | null>(null);
  const [externalTransition, setExternalTransition] = useState<ExternalTransition | null>(null);

  const publish = useCallback((snapshot: OfficeInformationRequestSnapshot | null | undefined) => {
    if (!snapshot) return;
    setPublished((current) => (current && current.fetchedAt >= snapshot.fetchedAt ? current : snapshot));
  }, []);

  const reportExternalTransition = useCallback((workflow: OfficeTransitionedWorkflowState) => {
    setExternalTransition((current) => ({ id: (current?.id ?? 0) + 1, workflow }));
  }, []);

  const snapshot = published && published.fetchedAt > initial.fetchedAt ? published : initial;
  const value = useMemo(
    () => ({ snapshot, publish, externalTransition, reportExternalTransition }),
    [snapshot, publish, externalTransition, reportExternalTransition],
  );

  return <InformationRequestsStateContext.Provider value={value}>{children}</InformationRequestsStateContext.Provider>;
}

export function useInformationRequestsState(): InformationRequestsStateValue {
  return useContext(InformationRequestsStateContext);
}
