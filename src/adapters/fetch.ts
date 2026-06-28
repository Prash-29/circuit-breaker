import { CircuitBreaker } from "../registry";

/** Minimal structural type for a fetch implementation (no DOM lib needed). */
export type FetchLike = (input: unknown, init?: unknown) => Promise<unknown>;

function urlOf(input: unknown): string {
  if (typeof input === "string") {
    return input;
  }
  if (input && typeof input === "object") {
    const url = (input as Record<string, unknown>)["url"];
    if (typeof url === "string") {
      return url;
    }
  }
  return String(input);
}

function methodOf(input: unknown, init: unknown): string | undefined {
  const fromInit =
    init && typeof init === "object"
      ? (init as Record<string, unknown>)["method"]
      : undefined;
  if (typeof fromInit === "string") {
    return fromInit;
  }
  const fromReq =
    input && typeof input === "object"
      ? (input as Record<string, unknown>)["method"]
      : undefined;
  return typeof fromReq === "string" ? fromReq : undefined;
}

/**
 * Wrap a fetch implementation so every call is guarded by the breaker. The
 * returned function has the same signature as `fetch`. A non-2xx Response is
 * still returned to the caller (fetch does not throw on HTTP errors); the
 * breaker classifies it by status. Network rejections are recorded then
 * re-thrown. A request whose breaker is open rejects with CircuitOpenError and
 * is never sent.
 *
 * Defaults to the global `fetch` (Node 18+). Pass `fetchImpl` to use a custom
 * client or a per-instance fetch.
 */
export function wrapFetch(
  breaker: CircuitBreaker,
  fetchImpl?: FetchLike,
): FetchLike {
  const impl =
    fetchImpl ?? (globalThis as { fetch?: FetchLike }).fetch;
  if (typeof impl !== "function") {
    throw new Error(
      "wrapFetch: no fetch implementation available; pass one explicitly",
    );
  }
  return (input: unknown, init?: unknown) =>
    breaker.guard(
      { url: urlOf(input), method: methodOf(input, init) },
      () => impl(input, init),
    );
}
