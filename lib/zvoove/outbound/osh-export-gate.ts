// The Belehrung OSH export (training dates -> zvoove employee OSH record) is a write to zvoove that
// cannot be undone (no DELETE endpoint, no idempotency key). One operations switch, OFF by default:
// BELEHRUNGEN_OSH_EXPORT_ENABLED=true in the environment. With it unset nothing is read from or sent to
// zvoove by the job, and setting it back to anything else stops the export again without a deploy.
export function isBelehrungOshExportEnabled(): boolean {
  return process.env.BELEHRUNGEN_OSH_EXPORT_ENABLED === "true";
}
