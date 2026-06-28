import { Clock } from "./breaker";
import { CircuitBreaker } from "./registry";
import { RegistryConfig } from "./types";

export { Breaker } from "./breaker";
export type { Clock } from "./breaker";
export { CircuitBreaker } from "./registry";
export type { Matched } from "./registry";
export { CircuitOpenError, isCircuitOpenError } from "./errors";
export { classifyStatus, defaultIsSuccess, statusOf } from "./classify";
export { matchTarget, resolveRules } from "./matcher";
export type { MatchResult } from "./matcher";
export { wrapFetch } from "./adapters/fetch";
export type { FetchLike } from "./adapters/fetch";
export { attachAxios } from "./adapters/axios";
export type { AxiosInstanceLike } from "./adapters/axios";
export { emailAlerter } from "./adapters/email";
export type { EmailAlertOptions, MailTransporter } from "./adapters/email";
export {
  BreakerState,
  type BreakerLevel,
  type BreakerSnapshot,
  type EndpointRule,
  type GuardRequest,
  type Outcome,
  type RegistryConfig,
  type ResolvedTuning,
  type Rule,
  type RuleHooks,
  type RuleTuning,
  type ServiceRule,
  type StateChangeEvent,
  type StatusClassification,
} from "./types";

/**
 * Build a circuit breaker from a rule checklist. Create one per process at
 * startup, then place it in front of outgoing requests via the axios/fetch
 * adapters or {@link CircuitBreaker.guard} / {@link CircuitBreaker.wrap}.
 */
export function createBreaker(
  config: RegistryConfig,
  now?: Clock,
): CircuitBreaker {
  return new CircuitBreaker(config, now);
}
