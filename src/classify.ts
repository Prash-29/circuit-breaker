import { Outcome, StatusClassification } from "./types";

/** Default success predicate: any 2xx. */
export function defaultIsSuccess(status: number): boolean {
  return status >= 200 && status < 300;
}

/**
 * Classify a response status against a rule.
 *
 * Precedence:
 *  1. status in `failedServerResStatus` -> failure
 *  2. status in `successServerStatus`   -> success
 *  3. otherwise -> `isSuccess(status)` (registry default, 2xx)
 *
 * `status === undefined` (network error, no response) is always a failure.
 */
export function classifyStatus(
  status: number | undefined,
  rule: StatusClassification,
  isSuccess: (status: number) => boolean,
): Outcome {
  if (status === undefined) {
    return "failure";
  }
  if (rule.failedServerResStatus?.includes(status)) {
    return "failure";
  }
  if (rule.successServerStatus?.includes(status)) {
    return "success";
  }
  return isSuccess(status) ? "success" : "failure";
}

/**
 * Best-effort status extraction for both fetch (`Response.status`) and axios
 * (`response.status`, error `err.response.status`) shapes.
 */
export function statusOf(value: unknown, isError: boolean): number | undefined {
  if (value == null || typeof value !== "object") {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (isError) {
    const response = record["response"];
    const fromResponse = readStatus(response);
    if (fromResponse !== undefined) {
      return fromResponse;
    }
  }
  return readStatus(record);
}

function readStatus(value: unknown): number | undefined {
  if (value == null || typeof value !== "object") {
    return undefined;
  }
  const status = (value as Record<string, unknown>)["status"];
  return typeof status === "number" ? status : undefined;
}
