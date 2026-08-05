"use client";

import { useEffect, useRef, useState } from "react";
import { StartForm } from "@/components/start-form";
import { RecoveryForm } from "@/components/recovery-form";

type StartMode = "new" | "continue";

const NEW_MODE_HEADING = "Onboarding starten";
const NEW_MODE_SUPPORTING_TEXT =
  "Geben Sie Ihre Kontaktdaten ein, um mit dem Onboarding zu beginnen.";
const NEW_MODE_SWITCH_LABEL = "Sie haben bereits begonnen? Vorgang fortsetzen";

const CONTINUE_MODE_HEADING = "Vorgang fortsetzen";
const CONTINUE_MODE_SUPPORTING_TEXT =
  "Sie haben bereits mit dem Onboarding begonnen? Geben Sie Ihre E-Mail-Adresse ein. Wir senden Ihnen einen Link zum Fortsetzen.";
const CONTINUE_MODE_SWITCH_LABEL = "Noch nicht begonnen? Onboarding starten";

const SWITCH_BUTTON_CLASSNAME =
  "mx-auto text-sm text-brand-pink underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-2 rounded";

export function StartModeSwitcher() {
  const [mode, setMode] = useState<StartMode>("new");
  const headingRef = useRef<HTMLHeadingElement>(null);
  const isFirstRender = useRef(true);

  // Moves focus to the newly shown mode's heading on every switch — but
  // not on initial mount, where the page's own natural focus (or lack
  // thereof) should be left alone.
  useEffect(() => {
    if (isFirstRender.current) {
      isFirstRender.current = false;
      return;
    }
    headingRef.current?.focus();
  }, [mode]);

  if (mode === "continue") {
    return (
      <div className="flex flex-col gap-6">
        <div className="text-center">
          <h1
            ref={headingRef}
            tabIndex={-1}
            className="text-xl font-bold text-brand-charcoal outline-none sm:text-2xl"
          >
            {CONTINUE_MODE_HEADING}
          </h1>
          <p className="mt-2 text-sm text-brand-muted">{CONTINUE_MODE_SUPPORTING_TEXT}</p>
        </div>
        <RecoveryForm />
        <button
          type="button"
          onClick={() => setMode("new")}
          className={SWITCH_BUTTON_CLASSNAME}
        >
          {CONTINUE_MODE_SWITCH_LABEL}
        </button>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-6">
      <div className="text-center">
        <h1
          ref={headingRef}
          tabIndex={-1}
          className="text-xl font-bold text-brand-charcoal outline-none sm:text-2xl"
        >
          {NEW_MODE_HEADING}
        </h1>
        <p className="mt-2 text-sm text-brand-muted">{NEW_MODE_SUPPORTING_TEXT}</p>
      </div>
      <StartForm />
      <button type="button" onClick={() => setMode("continue")} className={SWITCH_BUTTON_CLASSNAME}>
        {NEW_MODE_SWITCH_LABEL}
      </button>
    </div>
  );
}
