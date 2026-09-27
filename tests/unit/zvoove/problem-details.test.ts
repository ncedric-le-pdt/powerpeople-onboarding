import { describe, expect, test } from "vitest";
import { summarizeProblemDetails } from "@/lib/zvoove/problem-details";

// A realistic ASP.NET Core validation ProblemDetails, including fields
// that must never survive summarization (instance, detail content,
// validation messages, arbitrary extension properties).
const FULL_PROBLEM = {
  type: "https://tools.ietf.org/html/rfc9110#section-15.5.1",
  title: "One or more validation errors occurred.",
  status: 400,
  detail: "Contact type 'AE' is not valid for candidate 100007164 (max.mustermann@example.invalid)",
  instance: "/temp-staffing-de/v2/candidates/100007164/contacts",
  errors: {
    ContactTypeId: ["The value 'AE' is not valid for candidate Max Mustermann."],
    "$.completed": ["Unexpected value true."],
  },
  traceId: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
  candidateName: "Max Mustermann",
  submitted: { contactTypeId: "AE" },
};

describe("summarizeProblemDetails — whitelisted fields", () => {
  test("keeps exactly the whitelisted, validated fields of a realistic ProblemDetails", () => {
    expect(summarizeProblemDetails(FULL_PROBLEM)).toEqual({
      type: "https://tools.ietf.org/html/rfc9110#section-15.5.1",
      title: "One or more validation errors occurred.",
      status: 400,
      validationFields: ["ContactTypeId", "$.completed"],
      traceId: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
      detailPresent: true,
      detailLength: FULL_PROBLEM.detail.length,
    });
  });

  test("the summary's key set never contains anything outside the whitelist", () => {
    const summary = summarizeProblemDetails(FULL_PROBLEM)!;
    for (const key of Object.keys(summary)) {
      expect(["status", "type", "title", "validationFields", "traceId", "detailPresent", "detailLength"]).toContain(key);
    }
  });

  test("drops instance", () => {
    expect(summarizeProblemDetails(FULL_PROBLEM)).not.toHaveProperty("instance");
  });

  test("drops unknown / additional properties", () => {
    const summary = summarizeProblemDetails(FULL_PROBLEM)!;
    expect(summary).not.toHaveProperty("candidateName");
    expect(summary).not.toHaveProperty("submitted");
    expect(summary).not.toHaveProperty("errors");
  });

  test("never exposes detail content — only presence and length", () => {
    const summary = summarizeProblemDetails(FULL_PROBLEM)!;
    const serialized = JSON.stringify(summary);
    expect(summary).not.toHaveProperty("detail");
    expect(serialized).not.toContain("not valid for candidate");
    expect(serialized).not.toContain("100007164");
    expect(serialized).not.toContain("example.invalid");
  });

  test("keeps validation field names but never validation messages", () => {
    const serialized = JSON.stringify(summarizeProblemDetails(FULL_PROBLEM));
    expect(serialized).toContain("ContactTypeId");
    expect(serialized).not.toContain("Max Mustermann");
    expect(serialized).not.toContain("Unexpected value true");
  });
});

describe("summarizeProblemDetails — detail presence/length", () => {
  test("absent detail -> detailPresent false, no detailLength", () => {
    expect(summarizeProblemDetails({ status: 400 })).toEqual({ status: 400, detailPresent: false });
  });

  test("empty-string or non-string detail counts as not present", () => {
    expect(summarizeProblemDetails({ detail: "" })).toEqual({ detailPresent: false });
    expect(summarizeProblemDetails({ detail: { nested: "x" } })).toEqual({ detailPresent: false });
  });

  test("detailLength is bounded", () => {
    const summary = summarizeProblemDetails({ detail: "x".repeat(250_000) })!;
    expect(summary.detailPresent).toBe(true);
    expect(summary.detailLength).toBe(100_000);
  });
});

describe("summarizeProblemDetails — status", () => {
  test.each([[99], [600], [400.5], ["400"], [null]])("rejects invalid status %p", (status) => {
    expect(summarizeProblemDetails({ status })).not.toHaveProperty("status");
  });

  test("accepts integer statuses 100 and 599", () => {
    expect(summarizeProblemDetails({ status: 100 })?.status).toBe(100);
    expect(summarizeProblemDetails({ status: 599 })?.status).toBe(599);
  });
});

describe("summarizeProblemDetails — type", () => {
  test("accepts about:blank", () => {
    expect(summarizeProblemDetails({ type: "about:blank" })?.type).toBe("about:blank");
  });

  test.each([
    ["javascript:alert(1)"],
    ["https://example.invalid/errors?candidate=100007164"],
    ["https://example.invalid/errors with space"],
    ["ftp://example.invalid/x"],
    [`https://example.invalid/${"a".repeat(201)}`],
    [42],
  ])("rejects unsafe or malformed type %p", (type) => {
    expect(summarizeProblemDetails({ type })).not.toHaveProperty("type");
  });
});

describe("summarizeProblemDetails — title", () => {
  test("removes control characters and collapses whitespace", () => {
    expect(summarizeProblemDetails({ title: "Bad\u0000 Request‮\n\tnow" })?.title).toBe("Bad Request now");
  });

  test("redacts e-mail addresses (greedily, including adjacent punctuation — over-redaction is the safe direction) and long digit runs", () => {
    expect(summarizeProblemDetails({ title: "Candidate 100007164 (a.b@example.invalid) rejected, code 42" })?.title).toBe(
      "Candidate [n] [email] rejected, code 42",
    );
  });

  test("caps length at 120 characters", () => {
    expect(summarizeProblemDetails({ title: "T".repeat(500) })?.title).toHaveLength(120);
  });

  test("drops a title that sanitizes to empty, or a non-string title", () => {
    expect(summarizeProblemDetails({ title: "\u0000\u0001  " })).not.toHaveProperty("title");
    expect(summarizeProblemDetails({ title: 123 })).not.toHaveProperty("title");
  });
});

describe("summarizeProblemDetails — validation field names", () => {
  test("rejects unsafe field names and keeps safe ones", () => {
    const summary = summarizeProblemDetails({
      errors: {
        "request.contactTypeId": ["m"],
        "reminderOperators[0]": ["m"],
        "": ["m"],
        "has space": ["m"],
        "a@b.invalid": ["m"],
        ["x".repeat(65)]: ["m"],
      },
    });
    expect(summary?.validationFields).toEqual(["request.contactTypeId", "reminderOperators[0]"]);
  });

  test("keeps at most 20 field names", () => {
    const errors = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`Field${i}`, ["m"]]));
    expect(summarizeProblemDetails({ errors })?.validationFields).toHaveLength(20);
  });

  test("an errors array (not an object) yields no validation fields", () => {
    expect(summarizeProblemDetails({ errors: ["ContactTypeId is invalid"] })).not.toHaveProperty("validationFields");
  });

  test("an errors object with no safe keys yields no validation fields", () => {
    expect(summarizeProblemDetails({ errors: { "has space": ["m"] } })).not.toHaveProperty("validationFields");
  });
});

describe("summarizeProblemDetails — traceId", () => {
  test.each([["trace id with spaces"], ["<script>"], ["a".repeat(129)], [12345]])("rejects unsafe traceId %p", (traceId) => {
    expect(summarizeProblemDetails({ traceId })).not.toHaveProperty("traceId");
  });

  test("accepts a W3C-style trace identifier", () => {
    expect(summarizeProblemDetails({ traceId: "0HMVD1O2J3K4L:00000001" })?.traceId).toBe("0HMVD1O2J3K4L:00000001");
  });
});

describe("summarizeProblemDetails — non-object input", () => {
  test.each([[null], [undefined], [[{ status: 400 }]], ["Bad Request"], [400], [true]])("returns undefined for %p", (raw) => {
    expect(summarizeProblemDetails(raw)).toBeUndefined();
  });

  test("an empty object yields only detailPresent: false", () => {
    expect(summarizeProblemDetails({})).toEqual({ detailPresent: false });
  });
});
