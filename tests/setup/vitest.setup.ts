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

// Deliberately nothing else here: no dotenv loading, no Supabase client
// construction, no global fetch/network mocks. Unit and component tests
// must never see real credentials — see tests/helpers/environment.ts for
// the explicit, opt-in guard integration tests use instead.
