import { afterEach } from "vitest";
import { cleanup } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";

// vitest.config.ts does not enable `test.globals`, so React Testing
// Library's own auto-cleanup (which only registers itself when it
// detects global test-framework hooks) never fires on its own here —
// this explicit afterEach is required, not redundant, for this project's
// configuration.
afterEach(() => {
  cleanup();
});

// jsdom does not implement Element.scrollIntoView (no layout engine to
// scroll) — components/ui/searchable-combobox.tsx calls it on every
// highlighted-option change. A no-op polyfill, not a mock of anything
// this project owns: without it, every test that opens the combobox
// (Personal Data's/Address's nationality/country fields) throws
// "scrollIntoView is not a function" from a useEffect, unrelated to
// whatever behavior the test is actually checking.
//
// This setup file runs for every test file regardless of environment
// (vitest.config.ts's default is "node" — most unit/integration tests
// never load jsdom, where `Element` isn't a global at all), so the
// typeof guard is required, not defensive-coding excess.
if (typeof Element !== "undefined" && !Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

// jsdom does not implement HTMLDialogElement.showModal()/close() (no
// rendering engine to manage a top-layer/backdrop) —
// components/office/reject-document-dialog.tsx (Ticket 5.13.3) calls
// both from a useEffect whenever its `open` prop changes. Same
// reasoning and same narrow, behavior-preserving polyfill approach as
// the scrollIntoView polyfill above: showModal sets the `open`
// attribute (mirroring the real DOM property jsdom *does* support
// reading), close clears it and fires a real 'close' event so
// onClose-driven logic (RejectDocumentDialog's own cancel handling)
// still works under test.
if (typeof HTMLDialogElement !== "undefined" && !HTMLDialogElement.prototype.showModal) {
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
    this.removeAttribute("open");
    this.dispatchEvent(new Event("close"));
  };
}

// Deliberately nothing else here: no dotenv loading, no Supabase client
// construction, no global fetch/network mocks. Unit and component tests
// must never see real credentials — see tests/helpers/environment.ts for
// the explicit, opt-in guard integration tests use instead.
