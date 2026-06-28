import { Breaker, Clock } from "./breaker";
import { classifyStatus, defaultIsSuccess, statusOf } from "./classify";
import { CircuitOpenError } from "./errors";
import { matchTarget, resolveRules } from "./matcher";
import {
  BreakerLevel,
  BreakerSnapshot,
  GuardRequest,
  RegistryConfig,
  ResolvedTuning,
  Rule,
} from "./types";

const BUILT_IN_TUNING: ResolvedTuning = {
  failureThreshold: 5,
  cooldownMs: 30_000,
  successThreshold: 2,
};

/** A request's resolved breakers, returned by {@link CircuitBreaker.resolve}. */
export interface Matched {
  service?: { rule: Rule; breaker: Breaker };
  endpoint?: { rule: Rule; breaker: Breaker };
}

/**
 * Config-driven, two-level circuit breaker. Built once per process from a rule
 * checklist, then placed in front of every outgoing request (directly via
 * {@link guard} or through the axios/fetch adapters).
 *
 * Each request is matched against the rules to find its service rule and its
 * endpoint rule. The request passes only if both matched breakers are non-open;
 * the response status then classifies the call as success (count -1) or failure
 * (count +1) on each level. Requests matching no rule pass through untouched.
 *
 * State is in process memory only; each replica trips independently.
 */
export class CircuitBreaker {
  private readonly matchOn: "path" | "url";
  private readonly isSuccess: (status: number) => boolean;
  private readonly serviceBreakers = new Map<string, Breaker>();
  private readonly endpointBreakers = new Map<string, Breaker>();

  constructor(
    private readonly config: RegistryConfig,
    private readonly now: Clock = Date.now,
  ) {
    this.matchOn = config.matchOn ?? "path";
    this.isSuccess = config.defaultIsSuccess ?? defaultIsSuccess;
  }

  /**
   * Guard an outgoing request. Resolves the rules for `req.url`, rejects with
   * {@link CircuitOpenError} (without sending) when either matched breaker is
   * open, otherwise runs `fn`, classifies the result by status, and records the
   * outcome on both levels. The response is returned as-is even when its status
   * counts as a failure; network errors are recorded then re-thrown.
   */
  async guard<T>(req: GuardRequest, fn: () => Promise<T>): Promise<T> {
    const matched = this.resolve(req);
    const open = this.checkOpen(matched);
    if (open) {
      throw open;
    }

    let response: T | undefined;
    let thrown: unknown;
    let isError = false;
    try {
      response = await fn();
    } catch (error) {
      thrown = error;
      isError = true;
    }

    this.settle(matched, statusOf(isError ? thrown : response, isError));

    if (isError) {
      throw thrown;
    }
    return response as T;
  }

  /**
   * Resolve which service/endpoint breakers apply to a request. Low-level seam
   * for adapters; most callers should use {@link guard}.
   */
  resolve(req: GuardRequest): Matched {
    const target = matchTarget(req.url, this.matchOn);
    const { service, endpoint } = resolveRules(
      req.url,
      target,
      this.config.rules,
    );
    return {
      service: service
        ? { rule: service, breaker: this.breakerFor("service", service) }
        : undefined,
      endpoint: endpoint
        ? { rule: endpoint, breaker: this.breakerFor("endpoint", endpoint) }
        : undefined,
    };
  }

  /**
   * Return a {@link CircuitOpenError} if either matched breaker is open (and
   * advance OPEN -> HALF_OPEN when due), else null. Does not send anything.
   */
  checkOpen(matched: Matched): CircuitOpenError | null {
    if (matched.service && !matched.service.breaker.canRequest()) {
      return new CircuitOpenError({
        level: "service",
        key: matched.service.rule.match,
        retryAt: matched.service.breaker.retryAt(),
      });
    }
    if (matched.endpoint && !matched.endpoint.breaker.canRequest()) {
      return new CircuitOpenError({
        level: "endpoint",
        key: matched.endpoint.rule.match,
        retryAt: matched.endpoint.breaker.retryAt(),
      });
    }
    return null;
  }

  /** Record the outcome of a completed request on its matched breakers. */
  settle(matched: Matched, status: number | undefined): void {
    if (matched.service) {
      this.record(
        matched.service.breaker,
        classifyStatus(status, matched.service.rule, this.isSuccess),
      );
    }
    if (matched.endpoint) {
      this.record(
        matched.endpoint.breaker,
        classifyStatus(status, matched.endpoint.rule, this.isSuccess),
      );
    }
  }

  /**
   * Wrap a request function once and get back a guarded function with the same
   * signature. `req` may be static or derived per call from the arguments.
   */
  wrap<Args extends unknown[], T>(
    req: GuardRequest | ((...args: Args) => GuardRequest),
    fn: (...args: Args) => Promise<T>,
  ): (...args: Args) => Promise<T> {
    return (...args: Args) => {
      const resolved = typeof req === "function" ? req(...args) : req;
      return this.guard(resolved, () => fn(...args));
    };
  }

  /** Inspect a breaker by level and rule-match key. Null if not yet created. */
  stateOf(level: BreakerLevel, key: string): BreakerSnapshot | null {
    const map =
      level === "service" ? this.serviceBreakers : this.endpointBreakers;
    return map.get(key)?.snapshot() ?? null;
  }

  /** Force a single breaker back to CLOSED. */
  reset(level: BreakerLevel, key: string): void {
    const map =
      level === "service" ? this.serviceBreakers : this.endpointBreakers;
    map.get(key)?.reset();
  }

  /** Force every breaker back to CLOSED. */
  resetAll(): void {
    for (const breaker of this.serviceBreakers.values()) breaker.reset();
    for (const breaker of this.endpointBreakers.values()) breaker.reset();
  }

  /**
   * Snapshot every live breaker, grouped by level and keyed by rule `match`.
   * Only breakers that have seen at least one request appear.
   */
  snapshots(): {
    service: Record<string, BreakerSnapshot>;
    endpoint: Record<string, BreakerSnapshot>;
  } {
    const dump = (map: Map<string, Breaker>): Record<string, BreakerSnapshot> => {
      const out: Record<string, BreakerSnapshot> = {};
      for (const [key, breaker] of map) {
        out[key] = breaker.snapshot();
      }
      return out;
    };
    return {
      service: dump(this.serviceBreakers),
      endpoint: dump(this.endpointBreakers),
    };
  }

  /**
   * Print the state of every live breaker, one line each. Pass a custom sink
   * (e.g. a logger) instead of the default `console.log`.
   */
  printStatus(log: (line: string) => void = console.log): void {
    const lines: string[] = [];
    const collect = (level: BreakerLevel, map: Map<string, Breaker>): void => {
      for (const [key, breaker] of map) {
        const snap = breaker.snapshot();
        lines.push(
          `[${level}] ${key} :: ${snap.state} count=${snap.count}` +
            (snap.openedAt === null ? "" : ` openedAt=${snap.openedAt}`),
        );
      }
    };
    collect("service", this.serviceBreakers);
    collect("endpoint", this.endpointBreakers);
    if (lines.length === 0) {
      log("circuit-breaker: no breakers active yet");
      return;
    }
    log(`circuit-breaker status (${lines.length}):`);
    for (const line of lines) log(`  ${line}`);
  }

  private record(breaker: Breaker, outcome: "success" | "failure"): void {
    if (outcome === "success") {
      breaker.onSuccess();
    } else {
      breaker.onFailure();
    }
  }

  private breakerFor(level: BreakerLevel, rule: Rule): Breaker {
    const map =
      level === "service" ? this.serviceBreakers : this.endpointBreakers;
    let breaker = map.get(rule.match);
    if (!breaker) {
      breaker = new Breaker(this.resolveTuning(rule), this.now, (from, to) => {
        const event = {
          level,
          key: rule.match,
          from,
          to,
          at: this.now(),
          alertEmails: rule.alertEmails,
        };
        // Rule-level hook first, then the registry-wide one.
        rule.onStateChange?.(event);
        this.config.onStateChange?.(event);
      });
      map.set(rule.match, breaker);
    }
    return breaker;
  }

  private resolveTuning(rule: Rule): ResolvedTuning {
    const defaults = this.config.defaults ?? {};
    return {
      failureThreshold:
        rule.failureThreshold ??
        defaults.failureThreshold ??
        BUILT_IN_TUNING.failureThreshold,
      cooldownMs:
        rule.cooldownMs ?? defaults.cooldownMs ?? BUILT_IN_TUNING.cooldownMs,
      successThreshold:
        rule.successThreshold ??
        defaults.successThreshold ??
        BUILT_IN_TUNING.successThreshold,
    };
  }
}
