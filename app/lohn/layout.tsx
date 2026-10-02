import type { ReactNode } from "react";

// Pass-through layout that gives app/lohn/error.tsx a parent segment: an
// error.js does not wrap the layout.js it sits next to, only nested ones,
// and the throwing session check lives in app/lohn/(dashboard)/layout.tsx.
export default function LohnLayout({ children }: { children: ReactNode }) {
  return <>{children}</>;
}
