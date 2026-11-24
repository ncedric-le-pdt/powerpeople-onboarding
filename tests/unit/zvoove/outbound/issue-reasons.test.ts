import { describe, expect, test } from "vitest";
import { reasonForAdapterOutcome } from "@/lib/zvoove/outbound/issue-reasons";

describe("reasonForAdapterOutcome — a rejected READ is not an upload rejection", () => {
  test("a 4xx on the file listing is upload_failed, not upload_rejected", () => {
    expect(reasonForAdapterOutcome({ outcome: "failed", errorCode: "unexpected_status", errorHttpStatus: 422, failureStage: "file_listing" })).toEqual({
      reason: "upload_failed",
      failureStage: "file_listing",
    });
  });

  test("the same status on the upload itself is still upload_rejected", () => {
    expect(reasonForAdapterOutcome({ outcome: "failed", errorCode: "unexpected_status", errorHttpStatus: 422, failureStage: "file_upload" })).toEqual({
      reason: "upload_rejected",
      failureStage: "file_upload",
    });
  });

  test("a listing that fails with configuration_error still means the destination is not configured", () => {
    expect(reasonForAdapterOutcome({ outcome: "failed", errorCode: "configuration_error", failureStage: "file_listing" }).reason).toBe("destination_not_configured");
  });
});
