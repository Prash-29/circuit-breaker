import { BreakerSnapshot, BreakerState, ResolvedTuning } from "./types";

/** Injectable clock so tests need not sleep. */
export type Clock = () => number;

/**
 * A single in-memory leaky-bucket circuit breaker.
 *
 * - failure raises `count` by 1; success lowers it by 1 (floored at 0)
 * - `count >= failureThreshold` trips CLOSED -> OPEN
 * - after `cooldownMs` an OPEN breaker allows trial calls (HALF_OPEN)
 * - `successThreshold` consecutive trial successes close it; any trial failure
 *   re-opens it
 *
 * Knows nothing about service/endpoint keys; the registry composes two per call.
 * HALF_OPEN admits concurrent probes (no in-flight reservation) by design.
 */
export class Breaker {
  private state: BreakerState = BreakerState.CLOSED;
  private count = 0;
  private halfOpenSuccesses = 0;
  private openedAt: number | null = null;

  constructor(
    private readonly tuning: ResolvedTuning,
    private readonly now: Clock = Date.now,
    private readonly onTransition?: (
      from: BreakerState,
      to: BreakerState,
    ) => void,
  ) {}

  /**
   * Whether a call may proceed. Performs the OPEN -> HALF_OPEN transition when
   * the cooldown has elapsed. Does not mutate counts. Call once per guarded
   * call, before invoking the wrapped fn.
   */
  canRequest(): boolean {
    this.maybeHalfOpen();
    return this.state !== BreakerState.OPEN;
  }

  /** Record a successful guarded call. */
  onSuccess(): void {
    if (this.state === BreakerState.HALF_OPEN) {
      this.halfOpenSuccesses += 1;
      if (this.halfOpenSuccesses >= this.tuning.successThreshold) {
        this.close();
      }
      return;
    }
    if (this.state === BreakerState.CLOSED && this.count > 0) {
      this.count -= 1;
    }
  }

  /** Record a failed guarded call. */
  onFailure(): void {
    if (this.state === BreakerState.HALF_OPEN) {
      // A failed probe re-opens immediately.
      this.open();
      return;
    }
    if (this.state === BreakerState.CLOSED) {
      this.count += 1;
      if (this.count >= this.tuning.failureThreshold) {
        this.open();
      }
    }
  }

  /** Earliest epoch ms a rejected caller may retry (cooldown end). */
  retryAt(): number {
    if (this.openedAt === null) {
      return this.now();
    }
    return this.openedAt + this.tuning.cooldownMs;
  }

  snapshot(): BreakerSnapshot {
    return { state: this.state, count: this.count, openedAt: this.openedAt };
  }

  /** Force back to CLOSED (manual operator reset). */
  reset(): void {
    this.close();
  }

  private maybeHalfOpen(): void {
    if (
      this.state === BreakerState.OPEN &&
      this.openedAt !== null &&
      this.now() - this.openedAt >= this.tuning.cooldownMs
    ) {
      this.halfOpenSuccesses = 0;
      this.transition(BreakerState.HALF_OPEN);
    }
  }

  private open(): void {
    this.openedAt = this.now();
    this.halfOpenSuccesses = 0;
    this.transition(BreakerState.OPEN);
  }

  private close(): void {
    this.count = 0;
    this.halfOpenSuccesses = 0;
    this.openedAt = null;
    this.transition(BreakerState.CLOSED);
  }

  private transition(to: BreakerState): void {
    const from = this.state;
    if (from === to) {
      return;
    }
    this.state = to;
    this.onTransition?.(from, to);
  }
}
