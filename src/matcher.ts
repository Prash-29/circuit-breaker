import { EndpointRule, Rule, ServiceRule } from "./types";

export interface MatchResult {
  /** First service rule whose match is in the path and not excluded by skipList. */
  service?: ServiceRule;
  /** First endpoint rule whose match is in the path. */
  endpoint?: EndpointRule;
}

/**
 * Reduce a URL to the string the rules test against. With matchOn "path" the
 * query string is dropped so tokens/PII in query params are never matched or
 * surfaced. Falls back to the raw input when it is not a parseable URL (e.g. a
 * relative path passed to a client with a baseURL).
 */
export function matchTarget(url: string, matchOn: "path" | "url"): string {
  if (matchOn === "url") {
    return url;
  }
  try {
    // Base lets relative URLs parse; we only read pathname.
    const parsed = new URL(url, "http://placeholder.invalid");
    return parsed.pathname;
  } catch {
    const queryStart = url.indexOf("?");
    return queryStart === -1 ? url : url.slice(0, queryStart);
  }
}

/**
 * Resolve which service and endpoint rules apply to an outgoing target.
 * First match wins for each level (rules are evaluated in declared order).
 */
export function resolveRules(
  fullUrl: string,
  target: string,
  rules: Rule[],
): MatchResult {
  const result: MatchResult = {};
  for (const rule of rules) {
    if (rule.type === "service") {
      if (
        !result.service &&
        target.includes(rule.match) &&
        !isSkipped(target, fullUrl, rule)
      ) {
        result.service = rule;
      }
    } else if (!result.endpoint && target.includes(rule.match)) {
      result.endpoint = rule;
    }
    if (result.service && result.endpoint) {
      break;
    }
  }
  return result;
}

/** A service rule does not count endpoints whose path contains a skipList entry. */
function isSkipped(target: string, fullUrl: string, rule: ServiceRule): boolean {
  if (!rule.skipList || rule.skipList.length === 0) {
    return false;
  }
  return rule.skipList.some(
    (skip) => target.includes(skip) || fullUrl.includes(skip),
  );
}
