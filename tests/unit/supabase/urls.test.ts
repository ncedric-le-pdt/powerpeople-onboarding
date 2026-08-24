import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { getSupabaseInternalUrl, toPublicStorageUrl } from "@/lib/supabase/urls";

// "server-only" throws unconditionally on import outside a Next.js
// server-bundle context — same neutralization every other server-only
// unit test in this project uses (see the mocking convention shared by
// tests/unit/office/document-review-service.test.ts and this file's own
// sibling, tests/unit/applicants/document-service.test.ts). vi.mock calls
// are hoisted above imports by vitest's transform, so this still applies
// before lib/supabase/urls.ts is evaluated despite appearing below the
// import above in source order.
vi.mock("server-only", () => ({}));

describe("getSupabaseInternalUrl", () => {
  let envSnapshot: NodeJS.ProcessEnv;

  beforeEach(() => {
    envSnapshot = { ...process.env };
    delete process.env.SUPABASE_INTERNAL_URL;
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
  });

  afterEach(() => {
    process.env = envSnapshot;
  });

  test("prefers SUPABASE_INTERNAL_URL when both variables are set — the self-hosted-production case", () => {
    process.env.SUPABASE_INTERNAL_URL = "http://127.0.0.1:8000";
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://bewerberbogen.power-people.eu";

    expect(getSupabaseInternalUrl()).toBe("http://127.0.0.1:8000");
  });

  test("falls back to NEXT_PUBLIC_SUPABASE_URL when SUPABASE_INTERNAL_URL is unset — local dev/CI/hosted Supabase", () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = "http://127.0.0.1:54321";

    expect(getSupabaseInternalUrl()).toBe("http://127.0.0.1:54321");
  });

  test("throws when neither variable is set", () => {
    expect(() => getSupabaseInternalUrl()).toThrow(/SUPABASE_INTERNAL_URL/);
  });
});

describe("toPublicStorageUrl", () => {
  let envSnapshot: NodeJS.ProcessEnv;

  beforeEach(() => {
    envSnapshot = { ...process.env };
  });

  afterEach(() => {
    process.env = envSnapshot;
  });

  test("rewrites the internal origin onto the public origin, keeping path and query (including the signed token) untouched", () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://bewerberbogen.power-people.eu";

    const internalSignedUrl =
      "http://127.0.0.1:8000/storage/v1/object/sign/applicant-documents/some/path.pdf?token=abc123&download=";

    expect(toPublicStorageUrl(internalSignedUrl)).toBe(
      "https://bewerberbogen.power-people.eu/storage/v1/object/sign/applicant-documents/some/path.pdf?token=abc123&download=",
    );
  });

  test("is a no-op when the internal and public origins already match — local dev/CI/hosted Supabase", () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = "http://127.0.0.1:54321";

    const signedUrl = "http://127.0.0.1:54321/storage/v1/object/sign/applicant-documents/some/path.pdf?token=abc123";

    expect(toPublicStorageUrl(signedUrl)).toBe(signedUrl);
  });

  test("throws when NEXT_PUBLIC_SUPABASE_URL is missing", () => {
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;

    expect(() =>
      toPublicStorageUrl("http://127.0.0.1:8000/storage/v1/object/sign/applicant-documents/x?token=y"),
    ).toThrow(/NEXT_PUBLIC_SUPABASE_URL/);
  });
});
