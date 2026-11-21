import "server-only";
import type { BelehrungMonitorLoad, BelehrungMonitorListResult } from "@/lib/office/belehrungen-types";

type RpcResponse = { data: unknown; error: { code?: string } | null };

/**
 * Runs one monitoring-tab RPC and maps it. Any failure (RPC error, thrown exception, a row outside the closed
 * vocabularies) becomes `{ status: "error" }`: the tab renders an explicit error state and is never turned into
 * an empty list, which would read as "no problems". Only a generic code is logged (no row data).
 */
export async function loadMonitorView<T>(
  label: string,
  call: () => PromiseLike<RpcResponse>,
  map: (data: unknown) => BelehrungMonitorListResult<T>,
): Promise<BelehrungMonitorLoad<T>> {
  try {
    const { data, error } = await call();
    if (error) {
      console.error(`Failed to load Belehrungen ${label}`, { code: error.code ?? "UNKNOWN" });
      return { status: "error" };
    }
    return { status: "ok", result: map(data) };
  } catch {
    console.error(`Failed to load Belehrungen ${label}`, { code: "UNEXPECTED_RESPONSE_SHAPE" });
    return { status: "error" };
  }
}
