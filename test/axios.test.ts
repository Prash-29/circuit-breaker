import { describe, expect, it } from "vitest";
import {
  attachAxios,
  BreakerState,
  createBreaker,
  isCircuitOpenError,
} from "../src/index";

type Config = { url?: string; baseURL?: string; method?: string };
type ReqHandler = (c: Config) => Config | Promise<Config>;
type ResFulfilled = (r: { status?: number; config?: Config }) => unknown;
type ResRejected = (e: unknown) => unknown;

/**
 * Minimal axios-shaped client that actually runs the registered interceptors,
 * so the adapter is exercised end to end. `transport` decides the HTTP outcome.
 */
function fakeAxios(
  transport: (c: Config) => Promise<{ status: number; config: Config }>,
) {
  const reqHandlers: ReqHandler[] = [];
  const resHandlers: { f?: ResFulfilled; r?: ResRejected }[] = [];
  return {
    interceptors: {
      request: { use: (f: ReqHandler) => reqHandlers.push(f) },
      response: {
        use: (f?: ResFulfilled, r?: ResRejected) => resHandlers.push({ f, r }),
      },
    },
    async request(config: Config) {
      let cfg = config;
      for (const handler of reqHandlers) cfg = await handler(cfg);
      try {
        let response: unknown = await transport(cfg);
        for (const { f } of resHandlers) if (f) response = await f(response as never);
        return response;
      } catch (error) {
        let current = error;
        for (const { r } of resHandlers) {
          if (r) {
            try {
              current = await r(current);
            } catch (rejected) {
              current = rejected;
            }
          }
        }
        throw current;
      }
    },
  };
}

const okTransport = (status: number) => async (config: Config) => {
  if (status >= 400) {
    throw { config, response: { status } };
  }
  return { status, config };
};

describe("attachAxios", () => {
  it("trips after failing responses and blocks the next request", async () => {
    let t = 1_000_000;
    const cb = createBreaker(
      { rules: [{ type: "endpoint", match: "/policies", failureThreshold: 2 }] },
      () => t,
    );
    const client = fakeAxios(okTransport(500));
    attachAxios(client, cb);

    await expect(client.request({ url: "https://insurer.test/policies" })).rejects.toBeTruthy();
    await expect(client.request({ url: "https://insurer.test/policies" })).rejects.toBeTruthy();
    expect(cb.stateOf("endpoint", "/policies")?.state).toBe(BreakerState.OPEN);

    const err = await client.request({ url: "https://insurer.test/policies" }).catch((e) => e);
    expect(isCircuitOpenError(err)).toBe(true);
  });

  it("classifies a 2xx response as success", async () => {
    let t = 1_000_000;
    const cb = createBreaker(
      { rules: [{ type: "endpoint", match: "/policies", failureThreshold: 2 }] },
      () => t,
    );
    const client = fakeAxios(okTransport(200));
    attachAxios(client, cb);

    await client.request({ url: "https://insurer.test/policies" });
    expect(cb.stateOf("endpoint", "/policies")?.count).toBe(0);
    expect(cb.stateOf("endpoint", "/policies")?.state).toBe(BreakerState.CLOSED);
  });
});
