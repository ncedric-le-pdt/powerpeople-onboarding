import { vi } from "vitest";

// The OpenAPI spec's only documented server (see lib/zvoove/config.ts's
// ZVOOVE_BASE_URL) — fixed, not env-configurable, so matching by
// hostname here can never accidentally diverge from what the real
// client actually calls.
const ZVOOVE_HOST = "api.zvoove.cloud";

const CHANGELOG_PATH = "/temp-staffing-de/v3/candidates/changelog";
const CANDIDATE_LIST_PATH = "/temp-staffing-de/v1/candidates";
const CANDIDATE_PATH_PATTERN = /^\/temp-staffing-de\/v3\/candidates\/([^/]+)$/;

export type ZvooveCandidateFixture = {
  status: number;
  body?: unknown;
};

/**
 * A selective global-fetch stub for the real pipeline integration
 * suite: intercepts ONLY requests to api.zvoove.cloud and delegates
 * every other request (including every real call the local Supabase
 * client makes to PostgREST) to the original, un-stubbed fetch.
 *
 * Never makes a real network request to Zvoove itself — every
 * intercepted request is answered from an in-memory fixture, and an
 * unconfigured Zvoove endpoint/fixture throws loudly rather than
 * silently passing through or returning an empty success, so a test
 * can never accidentally pass by talking to the real API or by
 * papering over a request it didn't expect.
 */
export class ZvooveFetchStub {
  private readonly originalFetch: typeof fetch;
  private readonly changelogPages = new Map<number, unknown>();
  private readonly changelogStatuses = new Map<number, number>();
  private readonly candidates = new Map<string, ZvooveCandidateFixture>();
  private candidateList: ZvooveCandidateFixture | undefined;
  readonly calls: { path: string }[] = [];

  constructor() {
    this.originalFetch = globalThis.fetch;
  }

  /**
   * Configures a successful (200) response for one changelog page.
   * Mutually exclusive with setChangelogPageStatus() for the same page
   * number — whichever was called most recently wins, matching a
   * test's natural "reconfigure this page" intent across successive
   * attempts (e.g. fail, then retry with success).
   */
  setChangelogPage(pageNumber: number, body: unknown): void {
    this.changelogStatuses.delete(pageNumber);
    this.changelogPages.set(pageNumber, body);
  }

  /**
   * Simulates a Zvoove-side failure (e.g. a transient 5xx) for one
   * changelog page. Never a real network failure; a deliberately-
   * configured non-200 status, exactly like setCandidate()'s own
   * status/body shape. Mutually exclusive with setChangelogPage() for
   * the same page number — see its own comment.
   */
  setChangelogPageStatus(pageNumber: number, status: number): void {
    this.changelogPages.delete(pageNumber);
    this.changelogStatuses.set(pageNumber, status);
  }

  /**
   * Configures the response of GET /temp-staffing-de/v1/candidates (the
   * fast discovery list). Whichever was configured most recently wins, so a
   * test can fail one sweep and succeed the next.
   */
  setCandidateList(body: unknown): void {
    this.candidateList = { status: 200, body };
  }

  setCandidateListStatus(status: number): void {
    this.candidateList = { status, body: {} };
  }

  setCandidate(resourceId: string, fixture: ZvooveCandidateFixture): void {
    this.candidates.set(resourceId, fixture);
  }

  clearCandidate(resourceId: string): void {
    this.candidates.delete(resourceId);
  }

  install(): void {
    vi.stubGlobal("fetch", this.handleFetch);
  }

  /** Restores the real global fetch. Call in afterEach — never skip. */
  restore(): void {
    vi.stubGlobal("fetch", this.originalFetch);
    this.changelogPages.clear();
    this.changelogStatuses.clear();
    this.candidates.clear();
    this.candidateList = undefined;
    this.calls.length = 0;
  }

  private handleFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(rawUrl);

    if (url.hostname !== ZVOOVE_HOST) {
      return this.originalFetch(input, init);
    }

    this.calls.push({ path: url.pathname + url.search });

    if (url.pathname === CANDIDATE_LIST_PATH) {
      if (!this.candidateList) {
        throw new Error(
          "[ZvooveFetchStub] unexpected candidate-list request — no fixture configured via " +
            "setCandidateList(). Real Zvoove was NOT called.",
        );
      }
      return jsonResponse(this.candidateList.status, this.candidateList.body ?? {});
    }

    if (url.pathname === CHANGELOG_PATH) {
      const pageNumber = Number(url.searchParams.get("PageNumber") ?? "1");
      const failureStatus = this.changelogStatuses.get(pageNumber);
      if (failureStatus !== undefined) {
        return jsonResponse(failureStatus, {});
      }
      const body = this.changelogPages.get(pageNumber);
      if (body === undefined) {
        throw new Error(
          `[ZvooveFetchStub] unexpected changelog page requested (PageNumber=${pageNumber}) — ` +
            "no fixture configured via setChangelogPage(). Real Zvoove was NOT called.",
        );
      }
      return jsonResponse(200, body);
    }

    const match = url.pathname.match(CANDIDATE_PATH_PATTERN);
    if (match) {
      const resourceId = decodeURIComponent(match[1]);
      const fixture = this.candidates.get(resourceId);
      if (!fixture) {
        throw new Error(
          `[ZvooveFetchStub] unexpected candidate-detail request for resource id "${resourceId}" — ` +
            "no fixture configured via setCandidate(). Real Zvoove was NOT called.",
        );
      }
      return jsonResponse(fixture.status, fixture.body ?? {});
    }

    throw new Error(`[ZvooveFetchStub] unexpected Zvoove endpoint requested: ${url.pathname}. Real Zvoove was NOT called.`);
  };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}
