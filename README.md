# RateForge

RateForge is a TypeScript monorepo for a Redis-backed distributed rate limiting platform. It combines an Express API gateway, a dedicated rate-limiter service, a React dashboard, shared contracts, and a thin SDK.

The repository includes the following components.

- token bucket, fixed window, and sliding window algorithms
- Redis-backed counters with Lua-backed token bucket execution
- gateway-side auth, rule management, whitelist and blacklist controls
- Prometheus metrics, structured JSON logging, request and trace IDs, and blocked-traffic alerting
- a React dashboard for live metrics and admin rule management
- Docker, Docker Compose, Kubernetes manifests, and GitHub Actions validation and image builds
- k6 load-test scripts for burst, sustained, and spike scenarios

## Architecture

```mermaid
flowchart TD
    Dashboard[Dashboard] -->|Metrics, login, admin| Gateway[API gateway]
    SDK[SDK] -->|Quota checks, admin| Gateway
    Clients[Other HTTP clients] -->|Application requests| Gateway
    Gateway -->|Allowed proxy traffic| App[Your application]
    Gateway -->|Signed HTTP| Limiter[Rate limiter]
    Gateway -->|Rule snapshots and readiness checks| Redis[(Redis)]
    Limiter -->|IP lists, counters and rules| Redis
```

The gateway sends one signed policy request per protected request. The limiter checks both IP lists and, if neither matches, evaluates the applicable quota. The SDK’s explicit quota check follows a separate path. See [architecture and request flows](docs/architecture.md) and the [deployment runbook](docs/deployment-runbook.md).

**Local performance.** Consolidation increased delivered throughput and reduced gateway CPU time per completion. The 200-user transport reliability check still fails. See the [final load-test verdict](docs/load-test-results.md#final-load-test-verdict).

## Monorepo Layout

- `packages/api-gateway`: public HTTP gateway, admin API, readiness endpoints, metrics, and request logging
- `packages/rate-limiter`: algorithm execution, Redis integration, internal endpoints, metrics, and alerting
- `packages/dashboard`: Vite + React dashboard with `/` overview and `/rules` admin views
- `packages/sdk`: gateway client for quota checks, rule reads and client resets
- `packages/types`: shared domain contracts and constants
- `packages/config`: validated environment configuration
- `docs/adr`: architecture decision records
- `load-tests`: k6 scenarios and exported summary location
- `k8s`: deployment, service, config, and HPA manifests

## Algorithms

The limiter implements three algorithms.

- `token_bucket`: default algorithm, with a Redis Lua implementation for atomic refill and consume
- `fixed_window`: counter-based limiter for simple quota windows
- `sliding_window`: sorted-set-based limiter for more precise rolling windows

`leaky_bucket` exists in `AlgorithmType`, but the factory currently logs a warning and falls back to token bucket instead of providing a dedicated implementation

Rules must be enabled and match the HTTP method if one is specified. Among matching endpoint prefixes, the limiter looks for a tier-specific rule before a general rule. Within each group, longer prefixes precede shorter ones and `*` is the catch-all. A tier-specific wildcard can beat a more specific general rule. No match allows the request without debiting quota.

The matched rule chooses the algorithm. Authenticated user IDs share one budget across IPs for each rule and endpoint. Anonymous budgets use the IP. See [counter keys and generations](docs/architecture.md#counter-keys-and-generations) before changing a budget or migrating existing counters.

## Local Development

### Prerequisites

- Node.js 22.14+ and pnpm 10+
- Redis 7+
- Docker Desktop if you want the simplest full-stack local run
- k6 if you want to execute the load-test scripts locally

### Start with Docker Compose

From the repository root, copy the example only if you do not already have a local file. The commands below use Windows Command Prompt. On Unix use `cp .env.example .env` for a new file.

```cmd
if not exist .env copy .env.example .env
```

Set distinct private values for `JWT_SECRET` and `ADMIN_PASSPHRASE`. Use the same signing secret in the two Node services. Leave `ALERT_WEBHOOK_URL` empty unless you have a real sink. If you intend to proxy traffic, set `DOWNSTREAM_TARGET_URL` to a reachable application.

```cmd
docker compose up -d --build --wait
curl -fsS http://localhost:3001/ready
curl -fsS http://localhost:3000/ready
```

Open [the dashboard](http://localhost:4000), confirm the browser can reach the gateway at `http://localhost:3000`, and enter the admin passphrase to manage rules. Settings, including the passphrase, persist in that browser’s local storage. Use a trusted profile and clear site data when finished on a shared machine.

Compose starts Redis, the limiter, the gateway and the dashboard. Supply your own downstream app for proxy requests. An unavailable downstream can cause proxy errors even when readiness passes.

### Configuration

| Setting                                                        | How to use it                                                                                                                                                                          |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `REDIS_URL` and `RATE_LIMITER_URL`                             | Use host URLs for native processes. Compose supplies service DNS names and container ports.                                                                                            |
| `PORT`                                                         | One value per Node process. The example shows both services. Explicitly override it for manual startup.                                                                                |
| `GATEWAY_PORT`, `LIMITER_PORT`, `REDIS_PORT`, `DASHBOARD_PORT` | Compose host ports default to 3000, 3001, 6379 and 4000. Update browser URLs and CORS when changing them.                                                                              |
| `DOWNSTREAM_TARGET_URL`                                        | From Docker Desktop use `http://host.docker.internal:8080` for a host app. Container localhost points to that container. Use a service name for another container on the same network. |
| `FRONTEND_URL`                                                 | Exact dashboard origin for CORS. The gateway defaults to `http://localhost:4000`.                                                                                                      |
| `VITE_GATEWAY_URL`                                             | Browser-reachable build-time default. A saved URL wins, then the HTML meta value, then the build value, then `http://localhost:3000`.                                                  |
| `RULES_PATH`                                                   | Optional gateway bootstrap file location. The gateway validates the file at startup and seeds only an absent Redis rules key.                                                          |
| `LOG_LEVEL` and `ALERT_WEBHOOK_URL`                            | Service logging and optional limiter webhook. The default Compose file does not forward these, `RULES_PATH` or `FRONTEND_URL`. Use a service environment override when needed.         |

### Manual development

Start Redis 7 on the host and install dependencies. Build shared packages first.

```cmd
pnpm install --frozen-lockfile
pnpm --filter @rateforge/types build
pnpm --filter @rateforge/config build
```

Use separate terminals in the repository root. Running both servers with a single shared `PORT` causes a collision.

**Limiter**

```cmd
set "PORT=3001" && pnpm --filter @rateforge/rate-limiter dev
```

**Gateway**

```cmd
set "PORT=3000" && set "RATE_LIMITER_URL=http://localhost:3001" && set "FRONTEND_URL=http://localhost:4000" && set "DOWNSTREAM_TARGET_URL=http://localhost:8080" && pnpm --filter @rateforge/api-gateway dev
```

**Dashboard**

```cmd
pnpm --filter @rateforge/dashboard dev
```

Vite requests port 4000. If it selects another port, use the actual origin for `FRONTEND_URL` and restart the gateway. Vite reads its build environment from the repository root. Changing the Vite setting does not change Node service configuration.

## Verification Commands

Shared validation:

```cmd
pnpm build
pnpm lint
pnpm typecheck
pnpm test
```

Run `bash scripts/smoke.sh P2-M1-T4` for a non-mutating gateway health and readiness check. The admin smoke suite changes persistent data. Read [the disposable test instructions](CONTRIBUTING.md#integration-checks) before running it.

## API Reference

### Public gateway

| Method | Path                                                 | Access and result                                                                                                          |
| ------ | ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/health`, `/ready`, `/metrics`                      | Liveness, dependency readiness and Prometheus metrics                                                                      |
| POST   | `/api/v1/admin/login`                                | Send `{"passphrase":"…"}`. A successful response includes a seven-day JWT in `data.token`. Invalid credentials return 401. |
| POST   | `/api/v1/check`                                      | Bearer JWT. Evaluates the submitted identity and quota only. HTTP 200 can contain `data.allowed: false`.                   |
| GET    | `/api/v1/admin/rules`                                | Read the limiter’s active rules                                                                                            |
| POST   | `/api/v1/admin/rules`                                | Replace the complete ruleset. Returns 201 on persistence and 400 for invalid rules or duplicate IDs.                       |
| POST   | `/api/v1/admin/reset/:clientId`                      | Returns `data.clientId` and `data.deletedKeys`. Use the account ID or anonymous IP.                                        |
| POST   | `/api/v1/admin/blacklist`, `/api/v1/admin/whitelist` | Add an IP with `{"ip":"192.0.2.1"}`                                                                                        |

Admin operations after login require a valid JWT and admin privileges, then apply policy. Missing or invalid credentials return 401, missing privileges or blacklist membership return 403, and quota denials return 429 with `Retry-After`. A whitelist match bypasses quota. Unknown admin paths stay local. Generic proxy requests use anonymous IP policy unless an upstream middleware has populated an identity. The proxy does not itself authenticate the downstream application’s users.

### Obtain a token and read rules

In PowerShell, supply the same passphrase configured on the gateway. The login response token is a credential. Keep it out of logs and version control.

```powershell
$gateway = 'http://localhost:3000'
$passphrase = Read-Host 'Admin passphrase' -AsSecureString
$body = @{passphrase = [System.Net.NetworkCredential]::new('', $passphrase).Password} | ConvertTo-Json
$login = Invoke-RestMethod -Method Post -Uri "$gateway/api/v1/admin/login" -ContentType 'application/json' -Body $body
$headers = @{Authorization = "Bearer $($login.data.token)"}
Invoke-RestMethod -Uri "$gateway/api/v1/admin/rules" -Headers $headers
```

A replacement body for a **disposable** ruleset follows. This overwrites all existing rules. Save the previous snapshot first. Readers converge asynchronously, so validate the active rules after a write.

```json
{
  "rules": [
    {
      "id": "example-read",
      "endpointPattern": "/api/v1/example",
      "method": "GET",
      "windowMs": 60000,
      "maxRequests": 60,
      "algorithm": "token_bucket",
      "enabled": true
    }
  ]
}
```

### Internal limiter

The limiter verifies signed service headers on all `/api/v1` routes. Protect these routes from public ingress. Gateway bearer tokens alone do not authorize direct calls.

- `POST /api/v1/policy/check` evaluates lists and quota. `POST /api/v1/check` evaluates quota alone.
- `GET /api/v1/rules` and `POST /api/v1/reset/:clientId` read rules and reset matching counters.
- `POST /api/v1/blacklist` and `POST /api/v1/whitelist` add members. The corresponding `GET /api/v1/blacklist/check` and `GET /api/v1/whitelist/check` endpoints accept an `ip` query parameter.
- `GET /health`, `GET /ready` and `GET /metrics` sit outside service authentication.

## SDK Usage

Point the SDK at the API gateway for `checkLimit()`, `getRules()`, and
`resetLimit()`. This server-side example uses the configured admin passphrase
to obtain a gateway token. If you already have a bearer token, pass it as
`apiKey`. Reading rules and resetting counters require admin privileges.

```ts
import { AlgorithmType, RateForgeClient } from '@rateforge/sdk';

const client = new RateForgeClient({
  baseUrl: 'http://localhost:3000',
  passphrase: process.env.ADMIN_PASSPHRASE!,
});

const result = await client.checkLimit({
  clientId: 'user-123',
  identity: { userId: 'user-123', ip: '127.0.0.1', tier: 'pro' },
  endpoint: '/api/v1/example',
  method: 'GET',
  timestamp: Date.now(),
  algorithm: AlgorithmType.TOKEN_BUCKET,
});

const rules = await client.getRules();
```

Use a server-side consumer with the built SDK and shared types available. The client caches a passphrase-issued JWT and retries once after a 401 in that mode. The default timeout is five seconds per HTTP request. With `apiKey`, supply a bearer token without the `Bearer` prefix. Unmatched quotas arrive as two JSON nulls and decode to `Infinity`. Check `result.allowed` before treating a successful HTTP request as an admission.

## Observability

The services expose the following signals.

- Prometheus metrics from the gateway and limiter at `/metrics`
- structured Winston logs with request IDs and trace IDs
- dashboard polling every five seconds for request rate, blocked traffic, top blocked clients, and latency
- a limiter evaluation every 60 seconds when running, using cumulative limiter counters. A blocked ratio above 20% triggers an alert. This ratio differs from the gateway’s client-facing 429 rate

The dashboard has two routes.

- `/`: live metrics overview
- `/rules`: rules administration UI

## Load Testing

**Local measurements only.** The full Compose stack and k6 share one machine. CPU percentages reflect host contention as well as gateway efficiency. These runs do not estimate production capacity.

The [k6 profiles](load-tests/) default to `GET /api/v1/admin/rules`. They require k6 on PATH and a valid bearer token. To configure a local run, set these variables in the same PowerShell session as the login example.

```powershell
$env:RF_BASE_URL = $gateway
$env:RF_BEARER_TOKEN = $login.data.token
```

The available commands are `pnpm loadtest:burst`, `pnpm loadtest:sustained` and `pnpm loadtest:spike`. These consume quota. The harness accepts 2xx and 429 and fails on any transport error. Preserve prior summaries before reusing a profile name. Local stress testing is paused. See the [baseline](docs/baseline-perf.md) and [load-test report](docs/load-test-results.md).

## Deployment and demo

**Upgrade all limiter readers before gateway writers.** Older readers reject generation-bearing rule snapshots and lack the policy route. Follow the [deployment runbook](docs/deployment-runbook.md) for readiness, rollout and rollback. The repository includes [Compose](docker-compose.yml), [Kubernetes manifests](k8s/), [PR validation](.github/workflows/pr.yml) and [image publication](.github/workflows/build.yml). Publication alone does not deploy the stack.

Use the [local walkthrough](docs/loom-demo-script.md) for a demo. No public endpoint or recording is asserted here.

## ADRs

The decision records include dated amendments.

- [001 Redis for counters](docs/adr/001-redis-for-counters.md)
- [002 Token bucket as the default](docs/adr/002-token-bucket-default.md)
- [003 Lua for atomicity](docs/adr/003-lua-for-atomicity.md)
- [004 Fail open on Redis outage](docs/adr/004-fail-open-on-redis-outage.md)
