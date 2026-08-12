import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // pdfkit (Ticket 5.13.6's Personalfragebogen generator) reads its
  // standard-font AFM metrics files internally via a path relative to
  // its own module location (node_modules/pdfkit/js/data/*.afm) the
  // moment `new PDFDocument()` runs — confirmed against a real
  // `next build && next start` that Turbopack's production bundling of
  // that internal read does not resolve correctly at runtime (a bare
  // "/ROOT/node_modules/pdfkit/js/data/Helvetica.afm" ENOENT — an
  // unsubstituted build-time path placeholder, not a real path).
  // serverExternalPackages tells Next to require() pdfkit natively at
  // runtime instead of bundling it through Turbopack, so its own
  // __dirname-relative reads hit the real file on disk — the documented
  // fix for exactly this class of package (Next's own default list
  // already externalizes @react-pdf/renderer, sharp, canvas, etc. for
  // the same reason).
  serverExternalPackages: ["pdfkit"],
  // The company logo (public/powerpeople-logo.png) is read directly off
  // disk by lib/office/personalfragebogen-pdf.ts at request time ("use
  // the company logo if already available") — public/ is never traced
  // into a server route's own bundle by default, so it's added
  // explicitly here for the one route that needs it.
  outputFileTracingIncludes: {
    // A literal `[applicantId]` key does not match: `[...]` is glob
    // character-class syntax to the picomatch matcher these route globs
    // use, not a literal dynamic-segment placeholder — confirmed
    // against a real `next build && next start` (the include was
    // silently ignored until switched to this single-segment wildcard).
    "/office/applicants/*/export": ["public/powerpeople-logo.png"],
  },
};

export default nextConfig;
