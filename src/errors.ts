import { BreakerLevel } from "./types";

/**
 * Thrown when a request is rejected because its service- or endpoint-level
 * breaker is OPEN. The wrapped request was never sent.
 */
export class CircuitOpenError extends Error {
  readonly level: BreakerLevel;
  /** The rule `match` string keying the open breaker. Not the raw URL. */
  readonly key: string;
  /** Epoch ms when callers may retry (breaker eligible for HALF_OPEN trial). */
  readonly retryAt: number;

  constructor(args: { level: BreakerLevel; key: string; retryAt: number }) {
    super(`Circuit open for ${args.level} "${args.key}"; request not sent`);
    this.name = "CircuitOpenError";
    this.level = args.level;
    this.key = args.key;
    this.retryAt = args.retryAt;
  }
}

/** Type guard for catch blocks. */
export function isCircuitOpenError(error: unknown): error is CircuitOpenError {
  return error instanceof CircuitOpenError;
}
