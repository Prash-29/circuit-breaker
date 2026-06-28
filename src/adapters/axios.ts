import { statusOf } from "../classify";
import { isCircuitOpenError } from "../errors";
import { CircuitBreaker, Matched } from "../registry";

/** Symbol used to stash the resolved breakers on the request config. */
const MATCHED = Symbol("circuit-breaker:matched");

interface AxiosConfigLike {
  url?: string;
  baseURL?: string;
  method?: string;
  [key: string]: unknown;
}

interface AxiosErrorLike {
  config?: AxiosConfigLike;
  response?: { status?: number };
  status?: number;
}

interface InterceptorManagerLike<V> {
  use(
    onFulfilled?: (value: V) => V | Promise<V>,
    onRejected?: (error: unknown) => unknown,
  ): number;
}

/** Structural subset of an axios instance: just the interceptor managers. */
export interface AxiosInstanceLike {
  interceptors: {
    request: InterceptorManagerLike<AxiosConfigLike>;
    response: InterceptorManagerLike<{
      status?: number;
      config?: AxiosConfigLike;
    }>;
  };
}

function fullUrl(config: AxiosConfigLike): string {
  const base = config.baseURL ?? "";
  const url = config.url ?? "";
  if (!base) {
    return url;
  }
  if (!url) {
    return base;
  }
  return `${base.replace(/\/+$/, "")}/${url.replace(/^\/+/, "")}`;
}

/**
 * Attach the breaker to an axios instance via interceptors so every request
 * through it is guarded. Open breakers reject the request before it is sent;
 * responses and errors are classified by status and recorded.
 *
 * Works against any object shaped like an axios instance (axios, an
 * axios.create() instance, or a compatible client). Returns the same instance.
 *
 * Known limitation: a request that is cancelled after passing the open check
 * records no outcome (neither success nor failure).
 */
export function attachAxios<T extends AxiosInstanceLike>(
  client: T,
  breaker: CircuitBreaker,
): T {
  client.interceptors.request.use((config) => {
    const matched = breaker.resolve({
      url: fullUrl(config),
      method: config.method,
    });
    const openError = breaker.checkOpen(matched);
    if (openError) {
      return Promise.reject(openError);
    }
    (config as Record<PropertyKey, unknown>)[MATCHED] = matched;
    return config;
  });

  client.interceptors.response.use(
    (response) => {
      const matched = readMatched(response.config);
      if (matched) {
        breaker.settle(matched, statusOf(response, false));
      }
      return response;
    },
    (error: unknown) => {
      if (isCircuitOpenError(error)) {
        return Promise.reject(error);
      }
      const axiosError = error as AxiosErrorLike;
      const matched = readMatched(axiosError.config);
      if (matched) {
        breaker.settle(matched, statusOf(axiosError, true));
      }
      return Promise.reject(error);
    },
  );

  return client;
}

function readMatched(config: AxiosConfigLike | undefined): Matched | undefined {
  if (!config) {
    return undefined;
  }
  const value = (config as Record<PropertyKey, unknown>)[MATCHED];
  return value as Matched | undefined;
}
