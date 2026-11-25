"use client";

import { useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from "react";

const WIDTH = 288; // 18rem
const MARGIN = 8;

/**
 * A small explanation attached to a trigger: opens on mouse hover, keyboard focus and tap/click (touch), closes on
 * Escape, blur and a tap elsewhere. The trigger is a real button described by the tooltip
 * (aria-describedby), the tooltip text is always in the DOM. It is positioned `fixed` from the trigger so table
 * scroll containers cannot clip it, and it adds no height to the row it sits in.
 */
export function InfoTooltip({
  label,
  children,
  content,
  className = "",
}: {
  /** Accessible name of the trigger button. */
  label: string;
  /** What the trigger shows. */
  children: ReactNode;
  content: ReactNode;
  className?: string;
}) {
  const id = useId();
  const root = useRef<HTMLSpanElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [style, setStyle] = useState<CSSProperties>({});
  const open = hovered || focused || pinned;

  useEffect(() => {
    if (!open) return;
    // Follows the trigger while the page or the table scrolls (focusing it can itself scroll it into view).
    const place = () => {
      const rect = trigger.current?.getBoundingClientRect();
      if (!rect) return;
      const left = Math.max(MARGIN, Math.min(rect.left, window.innerWidth - WIDTH - MARGIN));
      setStyle({ top: rect.bottom + 6, left, width: Math.min(WIDTH, window.innerWidth - 2 * MARGIN) });
    };
    place();
    const close = () => {
      setHovered(false);
      setFocused(false);
      setPinned(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    const onPointerDown = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) close();
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
    };
  }, [open]);

  return (
    <span ref={root} className="inline-block" onMouseEnter={() => setHovered(true)} onMouseLeave={() => setHovered(false)}>
      <button
        ref={trigger}
        type="button"
        aria-label={label}
        aria-describedby={id}
        aria-expanded={open}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onClick={() => setPinned((value) => !value)}
        className={`rounded text-left outline-none focus-visible:ring-2 focus-visible:ring-brand-pink/60 ${className}`}
      >
        {children}
      </button>
      <span
        id={id}
        role="tooltip"
        hidden={!open}
        style={style}
        className="fixed z-50 rounded-lg border border-brand-border bg-white px-3 py-2 text-left text-xs font-normal normal-case tracking-normal text-brand-charcoal shadow-lg"
      >
        {content}
      </span>
    </span>
  );
}

/** The small (i) used in column headings. */
export function InfoIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 16 16" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.5">
      <circle cx="8" cy="8" r="6.25" />
      <path d="M8 7.25v3.5" strokeLinecap="round" />
      <circle cx="8" cy="5" r="0.5" fill="currentColor" />
    </svg>
  );
}
