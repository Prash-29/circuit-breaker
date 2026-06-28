/** Circuit breaker states. */
export enum BreakerState {
  /** Normal operation. Calls pass through. Failures raise the count. */
  CLOSED = "CLOSED",
  /** Tripped. Calls are rejected immediately without invoking the wrapped fn. */
  OPEN = "OPEN",
  /** Trial window. Calls are allowed to probe recovery. */
  HALF_OPEN = "HALF_OPEN",
}

/** Which level of the two-level breaker rejected a call. */
export type BreakerLevel = "service" | "endpoint";

/** Per-breaker tuning. Any field omitted falls back to registry defaults. */
export interface RuleTuning {
  /** Count value that trips a CLOSED breaker to OPEN. */
  failureThreshold?: number;
  /** Time (ms) a breaker stays OPEN before allowing a trial call (HALF_OPEN). */
  cooldownMs?: number;
  /** Consecutive trial successes required in HALF_OPEN to close. */
  successThreshold?: number;
}

/** Status-code classification shared by both rule types. */
export interface StatusClassification {
  /** Response statuses counted as success (count -1). */
  successServerStatus?: number[];
  /** Response statuses counted as failure (count +1). */
  failedServerResStatus?: number[];
}

/** Hooks a rule can carry. */
export interface RuleHooks {
  /**
   * Called when THIS rule's breaker changes state. Runs in addition to the
   * registry-wide `onStateChange`. Use it to react per endpoint/service:
   * alert, flip a feature flag, warm a fallback, etc.
   */
  onStateChange?: (event: StateChangeEvent) => void;
  /**
   * Recipients to alert for THIS rule's transitions. Surfaced on the
   * StateChangeEvent so an alerter (e.g. {@link emailAlerter}) can mail the
   * right people per route. Does not send anything on its own.
   */
  alertEmails?: string[];
}

/** A rule scoped to a single endpoint (one outgoing route). */
export interface EndpointRule
  extends RuleTuning,
    StatusClassification,
    RuleHooks {
  type: "endpoint";
  /** Substring searched in the outgoing request path; rule applies if found. */
  match: string;
}

/** A rule scoped to a whole service (aggregates its non-skipped endpoints). */
export interface ServiceRule
  extends RuleTuning,
    StatusClassification,
    RuleHooks {
  type: "service";
  /** Substring identifying the service (e.g. host) in the outgoing path. */
  match: string;
  /** Endpoint substrings under this service that must NOT count toward it. */
  skipList?: string[];
}

export type Rule = EndpointRule | ServiceRule;

/** Resolved, fully-populated tuning used by a live breaker. */
export interface ResolvedTuning {
  failureThreshold: number;
  cooldownMs: number;
  successThreshold: number;
}

export interface RegistryConfig {
  /** Route checklist evaluated against every outgoing request, in order. */
  rules: Rule[];
  /** Tuning applied to any rule that omits a field. */
  defaults?: RuleTuning;
  /**
   * Decides success/failure when a matched rule gives no status lists.
   * Default: 2xx is success, everything else failure.
   */
  defaultIsSuccess?: (status: number) => boolean;
  /**
   * What part of the URL the `match`/`skipList` substrings test against.
   * "path" (default) strips the query string — avoids matching/logging tokens
   * or PII carried in query params.
   */
  matchOn?: "path" | "url";
  /** Called whenever any breaker changes state. For logging/metrics. */
  onStateChange?: (event: StateChangeEvent) => void;
}

export interface StateChangeEvent {
  level: BreakerLevel;
  /** The rule `match` string that keys this breaker. Never the raw URL. */
  key: string;
  from: BreakerState;
  to: BreakerState;
  at: number;
  /** Recipients configured on the rule (`alertEmails`), if any. */
  alertEmails?: string[];
}

/** Identifies an outgoing request to guard. */
export interface GuardRequest {
  url: string;
  method?: string;
}

/** Snapshot of a single breaker for inspection. */
export interface BreakerSnapshot {
  state: BreakerState;
  /** Current leaky-bucket count. */
  count: number;
  openedAt: number | null;
}

/** Outcome of classifying a response/error against a rule. */
export type Outcome = "success" | "failure";
