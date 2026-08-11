import { ApplicantNotFound } from "@/components/office/applicant-not-found";

// Rendered by Next's own not-found mechanism (see page.tsx's two
// notFound() calls) — a real 404 response, not a route through the
// Office error boundary.
export default function OfficeApplicantDetailNotFound() {
  return <ApplicantNotFound />;
}
