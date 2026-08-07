import type { ReactNode } from "react";

// Thin pass-through layout. Its only real purpose this ticket is to give
// app/office/error.tsx a parent segment to attach to — an error.js does
// not wrap the layout.js it's a sibling of, only *nested* layouts below
// it (confirmed against node_modules/next/dist/docs/01-app/03-api-reference/03-file-conventions/error.md).
// Since the throwing auth check lives in app/office/(dashboard)/layout.tsx,
// the boundary has to sit here, one level up.
export default function OfficeLayout({ children }: { children: ReactNode }) {
  return <>{children}</>;
}
