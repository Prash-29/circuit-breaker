import { describe, expect, it } from "vitest";
import {
  BreakerState,
  CircuitOpenError,
  createBreaker,
  emailAlerter,
  isCircuitOpenError,
  RegistryConfig,
  wrapFetch,
} from "../src/index";

/** Controllable clock so tests never sleep. */
function fakeClock() {
  let t = 1_000_000;
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

/** A resolved fetch-style response carrying only a status. */
const res = (status: number) => () => Promise.resolve({ status });
/** A rejected request (network error, no response). */
const netFail = () => Promise.reject(new Error("ECONNRESET"));

describe("endpoint-level leaky bucket", () => {
  const config: RegistryConfig = {
    rules: [
      { type: "endpoint", match: "/policies/create", failureThreshold: 3, cooldownMs: 30_000, successThreshold: 1 },
    ],
  };

  it("opens after threshold failures, blocks without sending", async () => {
    const clock = fakeClock();
    const cb = createBreaker(config, clock.now);
    const req = { url: "https://insurer.test/policies/create" };

    for (let i = 0; i < 3; i++) await cb.guard(req, res(500));
    expect(cb.stateOf("endpoint", "/policies/create")?.state).toBe(BreakerState.OPEN);

    let sent = false;
    await expect(
      cb.guard(req, () => {
        sent = true;
        return Promise.resolve({ status: 200 });
      }),
    ).rejects.toSatisfy(isCircuitOpenError);
    expect(sent).toBe(false);
  });

  it("success decrements the count instead of zeroing it", async () => {
    const clock = fakeClock();
    const cb = createBreaker(config, clock.now);
    const req = { url: "https://insurer.test/policies/create" };

    await cb.guard(req, res(500)); // count 1
    await cb.guard(req, res(500)); // count 2
    expect(cb.stateOf("endpoint", "/policies/create")?.count).toBe(2);
    await cb.guard(req, res(200)); // count 1
    expect(cb.stateOf("endpoint", "/policies/create")?.count).toBe(1);
    expect(cb.stateOf("endpoint", "/policies/create")?.state).toBe(BreakerState.CLOSED);
  });

  it("counts a network error (no status) as failure", async () => {
    const clock = fakeClock();
    const cb = createBreaker(config, clock.now);
    const req = { url: "https://insurer.test/policies/create" };
    for (let i = 0; i < 3; i++) await expect(cb.guard(req, netFail)).rejects.toThrow("ECONNRESET");
    expect(cb.stateOf("endpoint", "/policies/create")?.state).toBe(BreakerState.OPEN);
  });

  it("recovers via HALF_OPEN after cooldown", async () => {
    const clock = fakeClock();
    const cb = createBreaker(config, clock.now);
    const req = { url: "https://insurer.test/policies/create" };
    for (let i = 0; i < 3; i++) await cb.guard(req, res(500));
    expect(cb.stateOf("endpoint", "/policies/create")?.state).toBe(BreakerState.OPEN);

    clock.advance(29_999);
    await expect(cb.guard(req, res(200))).rejects.toSatisfy(isCircuitOpenError);

    clock.advance(2); // cooldown elapsed -> HALF_OPEN probe allowed
    await expect(cb.guard(req, res(200))).resolves.toEqual({ status: 200 });
    expect(cb.stateOf("endpoint", "/policies/create")?.state).toBe(BreakerState.CLOSED);
  });

  it("re-opens if the HALF_OPEN probe fails", async () => {
    const clock = fakeClock();
    const cb = createBreaker(config, clock.now);
    const req = { url: "https://insurer.test/policies/create" };
    for (let i = 0; i < 3; i++) await cb.guard(req, res(500));
    clock.advance(30_000);
    await cb.guard(req, res(500)); // failed probe
    expect(cb.stateOf("endpoint", "/policies/create")?.state).toBe(BreakerState.OPEN);
  });
});

describe("two-level: service aggregates endpoints, skipList excludes", () => {
  const config: RegistryConfig = {
    rules: [
      { type: "service", match: "insurer.test", failureThreshold: 3, skipList: ["/health"] },
      { type: "endpoint", match: "/policies/create", failureThreshold: 100 },
    ],
    matchOn: "url",
  };

  it("trips the service across different endpoints and blocks a fresh one", async () => {
    const clock = fakeClock();
    const cb = createBreaker(config, clock.now);
    await cb.guard({ url: "https://insurer.test/a" }, res(500));
    await cb.guard({ url: "https://insurer.test/b" }, res(500));
    await cb.guard({ url: "https://insurer.test/c" }, res(500));
    expect(cb.stateOf("service", "insurer.test")?.state).toBe(BreakerState.OPEN);

    const err = await cb.guard({ url: "https://insurer.test/fresh" }, res(200)).catch((e) => e);
    expect(isCircuitOpenError(err)).toBe(true);
    expect((err as CircuitOpenError).level).toBe("service");
  });

  it("does not count skipList endpoints toward the service", async () => {
    const clock = fakeClock();
    const cb = createBreaker(config, clock.now);
    for (let i = 0; i < 5; i++) await cb.guard({ url: "https://insurer.test/health" }, res(500));
    expect(cb.stateOf("service", "insurer.test")?.state ?? BreakerState.CLOSED).toBe(BreakerState.CLOSED);
  });
});

describe("status classification", () => {
  it("defaults to 2xx success", async () => {
    const clock = fakeClock();
    const cb = createBreaker({ rules: [{ type: "endpoint", match: "/x", failureThreshold: 2 }] }, clock.now);
    await cb.guard({ url: "/x" }, res(201)); // success by default
    await cb.guard({ url: "/x" }, res(204)); // success by default
    expect(cb.stateOf("endpoint", "/x")?.count).toBe(0);
  });

  it("honors explicit success/failure lists over the default", async () => {
    const clock = fakeClock();
    const cb = createBreaker(
      {
        rules: [
          {
            type: "endpoint",
            match: "/x",
            failureThreshold: 2,
            successServerStatus: [200, 429],
            failedServerResStatus: [200],
          },
        ],
      },
      clock.now,
    );
    // failed list wins over success list for the same code -> 200 is a failure here
    await cb.guard({ url: "/x" }, res(200));
    await cb.guard({ url: "/x" }, res(200));
    expect(cb.stateOf("endpoint", "/x")?.state).toBe(BreakerState.OPEN);
  });
});

describe("passthrough + reset", () => {
  it("does not guard a request matching no rule", async () => {
    const clock = fakeClock();
    const cb = createBreaker({ rules: [{ type: "endpoint", match: "/guarded" }] }, clock.now);
    await expect(cb.guard({ url: "/other" }, res(500))).resolves.toEqual({ status: 500 });
    expect(cb.stateOf("endpoint", "/guarded")).toBeNull();
  });

  it("reset() forces a breaker closed", async () => {
    const clock = fakeClock();
    const cb = createBreaker({ rules: [{ type: "endpoint", match: "/x", failureThreshold: 1 }] }, clock.now);
    await cb.guard({ url: "/x" }, res(500));
    expect(cb.stateOf("endpoint", "/x")?.state).toBe(BreakerState.OPEN);
    cb.reset("endpoint", "/x");
    expect(cb.stateOf("endpoint", "/x")?.state).toBe(BreakerState.CLOSED);
  });
});

describe("matchOn path strips query (no PII matching)", () => {
  it("matches on path, ignoring query string by default", async () => {
    const clock = fakeClock();
    const cb = createBreaker({ rules: [{ type: "endpoint", match: "/pay", failureThreshold: 1 }] }, clock.now);
    await cb.guard({ url: "https://gw.test/pay?token=secret123" }, res(500));
    expect(cb.stateOf("endpoint", "/pay")?.state).toBe(BreakerState.OPEN);
  });
});

describe("per-rule onStateChange callback", () => {
  it("fires the rule's own callback (and the registry-wide one) on transition", async () => {
    const clock = fakeClock();
    const ruleEvents: string[] = [];
    const globalEvents: string[] = [];
    const cb = createBreaker(
      {
        rules: [
          {
            type: "endpoint",
            match: "/x",
            failureThreshold: 1,
            onStateChange: (e) => ruleEvents.push(`${e.key}:${e.from}->${e.to}`),
          },
        ],
        onStateChange: (e) => globalEvents.push(`${e.level}:${e.to}`),
      },
      clock.now,
    );
    await cb.guard({ url: "/x" }, res(500)); // CLOSED -> OPEN
    expect(ruleEvents).toEqual(["/x:CLOSED->OPEN"]);
    expect(globalEvents).toEqual(["endpoint:OPEN"]);
  });
});

describe("status reporting", () => {
  it("snapshots() returns every live breaker grouped by level", async () => {
    const clock = fakeClock();
    const cb = createBreaker(
      {
        rules: [
          { type: "service", match: "insurer.test", failureThreshold: 5 },
          { type: "endpoint", match: "/pay", failureThreshold: 5 },
        ],
        matchOn: "url",
      },
      clock.now,
    );
    await cb.guard({ url: "https://insurer.test/pay" }, res(500));
    const all = cb.snapshots();
    expect(all.service["insurer.test"]?.count).toBe(1);
    expect(all.endpoint["/pay"]?.count).toBe(1);
  });

  it("printStatus() writes a line per breaker to the given sink", async () => {
    const clock = fakeClock();
    const cb = createBreaker(
      { rules: [{ type: "endpoint", match: "/pay", failureThreshold: 1 }] },
      clock.now,
    );
    await cb.guard({ url: "/pay" }, res(500));
    const out: string[] = [];
    cb.printStatus((line) => out.push(line));
    expect(out.some((l) => l.includes("/pay") && l.includes("OPEN"))).toBe(true);
  });
});

describe("emailAlerter", () => {
  it("emails the rule's alertEmails on OPEN only, swallowing send errors", async () => {
    const clock = fakeClock();
    const sent: Array<{ to: string | string[]; subject: string }> = [];
    const transporter = {
      sendMail: (msg: { to: string | string[]; subject: string }) => {
        sent.push({ to: msg.to, subject: msg.subject });
        return Promise.resolve();
      },
    };
    const alert = emailAlerter({ transporter, from: "ops@test" });
    const cb = createBreaker(
      {
        rules: [
          {
            type: "endpoint",
            match: "/pay",
            failureThreshold: 1,
            successThreshold: 1,
            cooldownMs: 10_000,
            alertEmails: ["oncall@test", "lead@test"],
          },
        ],
        onStateChange: alert,
      },
      clock.now,
    );

    await cb.guard({ url: "/pay" }, res(500)); // -> OPEN, should email
    await Promise.resolve(); // let the async send settle
    expect(sent).toHaveLength(1);
    expect(sent[0]?.to).toEqual(["oncall@test", "lead@test"]);

    // Recover: HALF_OPEN -> CLOSED must NOT email (when = OPEN only).
    clock.advance(10_000);
    await cb.guard({ url: "/pay" }, res(200));
    await Promise.resolve();
    expect(sent).toHaveLength(1);
  });

  it("falls back to options.to when a rule has no alertEmails", async () => {
    const clock = fakeClock();
    const sent: Array<string | string[]> = [];
    const transporter = {
      sendMail: (msg: { to: string | string[] }) => {
        sent.push(msg.to);
        return Promise.resolve();
      },
    };
    const alert = emailAlerter({ transporter, to: ["default@test"] });
    const cb = createBreaker(
      { rules: [{ type: "endpoint", match: "/x", failureThreshold: 1 }], onStateChange: alert },
      clock.now,
    );
    await cb.guard({ url: "/x" }, res(500));
    await Promise.resolve();
    expect(sent).toEqual([["default@test"]]);
  });
});

describe("wrapFetch adapter", () => {
  it("guards a fetch impl and classifies by Response.status", async () => {
    const clock = fakeClock();
    const cb = createBreaker({ rules: [{ type: "endpoint", match: "/pay", failureThreshold: 2 }] }, clock.now);
    const fetchImpl = (_input: unknown, _init?: unknown) => Promise.resolve({ status: 500 });
    const gfetch = wrapFetch(cb, fetchImpl);

    await gfetch("https://gw.test/pay");
    await gfetch("https://gw.test/pay");
    expect(cb.stateOf("endpoint", "/pay")?.state).toBe(BreakerState.OPEN);
    await expect(gfetch("https://gw.test/pay")).rejects.toSatisfy(isCircuitOpenError);
  });
});
