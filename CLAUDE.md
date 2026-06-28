# circuit-breaker — project guide

Two-level, config-driven, in-memory circuit breaker for guarding **outbound** server API calls (axios/fetch/any promise). TypeScript, published to a private npm registry. Full design record: [docs/DESIGN.md](docs/DESIGN.md).

## Locked design decisions

- **Direction**: outbound only. Guards calls FROM this server TO upstreams (insurer/payment gateway/NBFC). Not inbound route middleware.
- **Two-level**: every request gates through its matching **service** breaker AND its matching **endpoint** breaker. Either OPEN -> reject before sending.
- **One instance per process**, many internal breakers. `createBreaker(config)` holds two maps: serviceBreakers + endpointBreakers, each keyed by a rule's `match` string.
- **Leaky bucket counting**: failure -> `count + 1`; success -> `count - 1` (floor 0, NOT reset). `count >= failureThreshold` trips OPEN.
- **Lazy cooldown**: no timers. `open()` stamps `openedAt`. The OPEN -> HALF_OPEN flip happens on the first request after `cooldownMs` elapses (checked in `canRequest`).
- **HALF_OPEN**: admits concurrent probes (no in-flight cap). `successThreshold` probe successes -> CLOSED; any probe failure -> OPEN.
- **Config-driven rules**: JSON checklist. `type: "service" | "endpoint"`, `match` substring, `skipList` (service only), `successServerStatus`/`failedServerResStatus`, per-rule tuning + hooks.
- **Matching**: substring on URL **path** by default (`matchOn: "path"` strips query string — keeps tokens/PII out of matching and logs). First match wins per level.
- **Status classification precedence**: `failedServerResStatus` -> `successServerStatus` -> default (2xx = success). No status (network error) = failure.
- **Callbacks**: per-rule `onStateChange` (fires first) + registry-wide `onStateChange`. Event = `{ level, key, from, to, at, alertEmails? }`. `key` is the rule `match`, never the raw URL.
- **Email alerts**: `emailAlerter({ transporter, ... })` builds an onStateChange handler. Fires on OPEN only by default. Recipients from rule `alertEmails` (fallback `to`). Transporter is **injected** (nodemailer-shaped) — SMTP creds live in env, never in package/config. Sends are non-blocking; failures swallowed + logged, never affect guarded traffic.

## Module map

| File | Role |
|---|---|
| `src/index.ts` | public exports + `createBreaker()` |
| `src/registry.ts` | `CircuitBreaker`: `guard()` + seam `resolve`/`checkOpen`/`settle`; inspect/reset/snapshots/printStatus |
| `src/matcher.ts` | URL -> path -> matching service + endpoint rule |
| `src/classify.ts` | response status -> success/failure; `statusOf` reads axios+fetch shapes |
| `src/breaker.ts` | single leaky-bucket state machine (one per rule key); injectable `Clock` |
| `src/adapters/axios.ts` | `attachAxios(client, breaker)` via interceptors |
| `src/adapters/fetch.ts` | `wrapFetch(breaker, fetchImpl?)` |
| `src/adapters/email.ts` | `emailAlerter(options)` |
| `src/types.ts` | all shapes |

## Request flow

`guard(req, fn)` -> `resolve` (match rules, get/create breakers) -> `checkOpen` (either OPEN? throw CircuitOpenError, nothing sent) -> run `fn` -> `settle` (classify status, count ± on both levels, maybe transition + fire callbacks) -> return response / rethrow network error. No rule matched = pass through unguarded.

## Conventions

- **No machine-specific absolute paths** in code/docs. Relative paths, env vars, placeholders.
- **No secrets** in code/config: SMTP creds, registry tokens via env (`NPM_TOKEN`, `SMTP_*`). `.npmrc` uses placeholders + `${NPM_TOKEN}`.
- **No real customer PII** in tests/fixtures — synthetic only. `match`/`key` never carry raw URLs.
- Tests use an injectable fake clock (no sleeping). Run `npm test`, `npm run typecheck`, `npm run build`.
- Dependency-light: adapters use structural typing (no hard axios/nodemailer dep).

## Known limitations

- In-memory per process: each replica trips independently (no shared/distributed state).
- HALF_OPEN admits concurrent probes (no `halfOpenMaxCalls` cap yet).
- Substring match is loose (`/policy` matches `/policy-archive`) — order rules, use specific `match`.
- No request-timeout wrapping; wrap your own timeout inside the call.
- A cancelled axios request that passed the open check records no outcome.

## Status

Not yet committed (fresh repo, no commits). 20 tests passing. Naming is plain `circuit-breaker` (no org/scope prefix). Publish needs registry URL + `NPM_TOKEN` filled into `.npmrc`.
