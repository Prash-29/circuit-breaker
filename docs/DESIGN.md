# Design record — circuit-breaker

Design history and rationale. For the quick reference, see [../CLAUDE.md](../CLAUDE.md). For usage, see [../README.md](../README.md).

## Requirements

- Guard **outbound** API calls from this server to upstreams (insurer / payment gateway / NBFC).
- Built **once at server start** from a declarative route checklist, then placed in front of every outgoing request.
- Compatible with **axios and fetch**, plus any promise-returning call.
- **Two-level**: isolate a single endpoint AND aggregate failures across a whole service.
- Decide success/failure by **response status**, configurable per rule, with a default.
- **Leaky bucket**: success lowers the failure count, failure raises it.
- Per-route reaction on state change (callback, email alert).
- In-memory, per process.

## Model

### Two-level gate

Each request resolves to (at most) one **service** rule and one **endpoint** rule. It passes only if both matched breakers are non-OPEN. After the call settles, the outcome is recorded on both levels.

```
request ──▶ [service breaker] ──▶ [endpoint breaker] ──▶ fn()
              non-OPEN?              non-OPEN?
              (all non-skip routes)  (this route only)
both record the outcome after fn settles
```

### One instance, many breakers

`createBreaker(config)` returns one `CircuitBreaker`. Internally:

```
CircuitBreaker
├─ serviceBreakers:  Map<match, Breaker>
└─ endpointBreakers: Map<match, Breaker>
```

Breakers are created lazily on first matching request, keyed by the rule's `match` string. Independent state per key.

### Leaky-bucket breaker (`breaker.ts`)

State: `state`, `count`, `openedAt`, `halfOpenSuccesses`.

- `onFailure`: CLOSED -> `count++`, open at `count >= failureThreshold`. HALF_OPEN -> `open()`.
- `onSuccess`: CLOSED -> `count--` (floor 0). HALF_OPEN -> `halfOpenSuccesses++`, close at `>= successThreshold`.
- `canRequest`: runs `maybeHalfOpen()` then returns `state !== OPEN`.
- `maybeHalfOpen`: if OPEN and `now - openedAt >= cooldownMs`, flip to HALF_OPEN.

```
CLOSED   ──count >= failureThreshold──▶ OPEN (openedAt = now)
OPEN     ──next req, cooldown elapsed──▶ HALF_OPEN
HALF_OPEN──success x successThreshold──▶ CLOSED (count = 0)
HALF_OPEN──any failure──▶ OPEN (cooldown restarts)
CLOSED   ──success──▶ count-- (floor 0)
```

Cooldown is **lazy**: no `setTimeout`. The flip is computed on the next request's `canRequest`. Cheap, no background work; the transition lands on first traffic after the deadline rather than exactly at it.

## Rule schema

```ts
type Rule = EndpointRule | ServiceRule;

interface EndpointRule {
  type: "endpoint";
  match: string;                    // substring tested against the path
  failureThreshold?: number;
  cooldownMs?: number;
  successThreshold?: number;
  successServerStatus?: number[];
  failedServerResStatus?: number[];
  onStateChange?: (e: StateChangeEvent) => void;
  alertEmails?: string[];
}

interface ServiceRule extends /* same tuning/hooks */ {
  type: "service";
  match: string;
  skipList?: string[];              // endpoint substrings excluded from the service count
}
```

Resolution order: rules evaluated in declared order; first match wins per level. A service rule does not match if any `skipList` entry is found in the target.

## Status classification

`classify.ts`, precedence:

1. status in `failedServerResStatus` -> failure
2. status in `successServerStatus` -> success
3. else `defaultIsSuccess(status)` (2xx) -> success / failure
4. no status (network error / rejected promise) -> failure

`statusOf(value, isError)` reads both fetch (`Response.status`) and axios (`response.status`, error `err.response.status`) shapes structurally.

## Matching and privacy

`matchOn: "path"` (default) parses the URL and matches on `pathname` only — the query string is dropped so tokens/PII in query params are never matched or surfaced in events/logs. `matchOn: "url"` matches the full string (used when `match` is a host). `StateChangeEvent.key` is always the rule `match`, never the raw URL.

## Adapters

- **axios** (`attachAxios`): request interceptor resolves rules + `checkOpen` (rejects with `CircuitOpenError`, nothing sent) and stashes the matched breakers on the config via a Symbol; response/error interceptors read the stash and `settle` by status. Reuses the core seam, no logic duplication.
- **fetch** (`wrapFetch`): wraps a fetch impl; classifies by `Response.status`. A non-2xx Response still returns to the caller (fetch does not throw on HTTP errors) — the breaker only counts it.
- **email** (`emailAlerter`): `onStateChange` handler; OPEN-only by default; recipients from rule `alertEmails` then `to`; transporter injected (nodemailer-shaped); non-blocking, swallow + log on send failure.

The core (`guard`/`wrap`) is transport-agnostic: any `() => Promise<{ status }>`.

## Decisions (and the alternatives rejected)

| Decision | Chosen | Rejected | Why |
|---|---|---|---|
| Direction | outbound | inbound middleware | guards upstream dependencies, the actual failure source |
| Instance model | global registry, string keys | per-service / per-route instances | one place to configure + inspect; rules already isolate |
| Scoping | two-level (service + endpoint) | single matched rule | want both per-route isolation and per-service aggregation |
| Counting | leaky bucket + per-rule cooldown | rolling time window / pure manual | matches "success reduces count" intent; no timers |
| Default success | 2xx | 200 only | avoids treating 201/204 as failures |
| Adapters | core + axios + fetch | core only / axios only | drop-in for the two common clients, core stays pure |
| nodemailer | injected transporter | hard dependency | lib stays lean; SMTP creds in env, not package |
| Cooldown | lazy (on next request) | background timer | no timers/leaks; accurate enough |
| HALF_OPEN probes | concurrent (no cap) | in-flight reservation | simpler; minor over-admit acceptable for v1 |

## Failure cases / limitations

- **Multiple replicas**: in-memory state is per process; each replica trips independently. For shared state a distributed store (e.g. Redis) would be needed — out of scope for v1.
- **HALF_OPEN burst**: a spike right after cooldown can send several concurrent probes. Add `halfOpenMaxCalls` if this matters.
- **Loose substring match**: `"/policy"` also matches `"/policy-archive"`. Order rules deliberately; prefer specific `match` strings.
- **No timeout**: the breaker does not bound request duration; wrap your own timeout inside the call.
- **Cancelled axios request**: if cancelled after passing the open check, no outcome is recorded.
- **Clock**: tests inject a fake `Clock`; production uses `Date.now`.

## Open / future

- `halfOpenMaxCalls` cap.
- Optional distributed state backend.
- Per-rule metrics export hook (beyond `onStateChange`).
- Publish: fill `.npmrc` registry URL + `NPM_TOKEN`, then `npm publish` (runs typecheck + test + build via `prepublishOnly`).
