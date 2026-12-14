# Contributing

## Prerequisites

- Node.js 22.14+
- pnpm 10+
- Redis 7+ or Docker Desktop

## Setup

1. Create a root environment file and replace the example credentials. Use the same `JWT_SECRET` and `ADMIN_PASSPHRASE` in both Node services. Keep credentials out of version control. Leave the webhook blank for local tests.

```cmd
if not exist .env copy .env.example .env
```

2. Install dependencies.

```cmd
pnpm install --frozen-lockfile
```

3. Build the shared packages first.

```cmd
pnpm --filter @rateforge/types build
pnpm --filter @rateforge/config build
```

## Running locally

Start the four services from the repository root. Verify both readiness endpoints after the containers start.

```cmd
docker compose up -d --build --wait
curl -fsS http://localhost:3001/ready
curl -fsS http://localhost:3000/ready
```

For a manual run, start Redis and follow [manual development](README.md#manual-development) in three separate terminals. Use quoted CMD assignments such as `set "PORT=3001"`. The two server processes otherwise read the same root `PORT`. Vite requests port 4000. Match the gateway’s `FRONTEND_URL` to the browser origin. Set the proxy target to an application reachable from the gateway’s network namespace. Compose does not include a downstream app.

## Required checks before a PR

Run the full repository checks from the root.

```cmd
pnpm build
pnpm lint
pnpm typecheck
pnpm test
```

An optional Bash helper runs the project validation sequence.

```bash
bash scripts/validate.sh
```

The Husky pre-commit hook runs `pnpm lint-staged`, so staged JS, TS, JSON, Markdown, YAML, and YML files are formatted or linted before commit.

Jest’s [shared setup](jest.setup.redis-mock.js) substitutes Redis. The types, config and dashboard packages currently discover no tests. A green workspace run does not verify browser behavior, live Redis or container networking. The [PR workflow](.github/workflows/pr.yml) runs tests separately and masks the coverage command’s exit status. Inspect the actual report before claiming coverage.

## Integration checks

- **Read-only probe.** Run `bash scripts/smoke.sh P2-M1-T4` with Bash and curl. Set `GATEWAY_URL` if the gateway is not at localhost port 3000. Both health and readiness must return 2xx.
- **Admin smoke on disposable data only.** `bash scripts/smoke.sh P2-M5-T5` requires curl, Node, a resolvable `jsonwebtoken` module and the running gateway’s `JWT_SECRET` exported to the shell. The helper does not source the root environment. Check `node -p "require.resolve('jsonwebtoken')"` first. A strict pnpm install may require pointing `NODE_PATH` at the gateway’s node_modules for this command. The chain replaces the complete ruleset, resets `smoke-client` and adds two list entries. Use an isolated stack, inspect each response, then discard only the test instance. Do not reuse a shared Redis volume.
- **Replica regression.** Build the workspace, start a dedicated empty local Redis on a separate port and set `RATEFORGE_TEST_REDIS_URL` to its explicit loopback URL, for example `redis://127.0.0.1:6381`. Run `node scripts/verify-rule-replicas.cjs`. The helper starts competing writers and limiter readers and exercises disconnection and write failure. It requires a disposable Redis instance with administrative command access.
- **Dashboard.** In a trusted browser, inspect the metrics request, save the gateway target and passphrase, open `/rules` directly and refresh. Only edit rules on a disposable stack. Clear the saved credentials when finished.

## Commit message format



This repo does not currently enforce commit-message linting, but contributors should use short imperative messages in `type(scope): summary` form.

Example subjects follow.

- `feat(gateway): add blocked-client metric`
- `fix(limiter): preserve trace ids in alert logs`
- `docs(readme): document manual local startup`

## Adding a new algorithm

1. Add or update the contract in `packages/types/src/index.ts` if the public rule shape changes.
2. Implement the in-memory algorithm under `packages/rate-limiter/src/algorithms/`.
3. Implement the Redis-backed version if the algorithm must work in distributed mode.
4. Wire the algorithm into `packages/rate-limiter/src/algorithms/factory.ts`.
5. Add unit tests and Redis integration tests for the new code path.
6. Update docs if the algorithm changes public behaviour, operational tradeoffs, or Redis key semantics.

Check the gateway disk and HTTP validators, the limiter snapshot schema, the dashboard rule editor and the SDK’s shared types. Decide whether an algorithm change needs a fresh counter generation. Update both the standalone and embedded token Lua when changing that script. Exercise concurrent debit and expiry against real Redis. Preserve the [reader-first rollout order](docs/deployment-runbook.md#upgrade-order).

If the change affects key structure, counter semantics, or failure mode, add or update an ADR in `docs/adr/`.

## Working on the gateway or admin API

Preserve the following boundaries.

- gateway middleware should remain thin and defer algorithm work to the limiter
- admin writes should continue to flow through the gateway and publish rule updates through Redis-backed storage
- public-facing response shapes should keep using the shared types package
- keep the SDK quota-only endpoint separate from gateway policy, including list precedence, individual lookup errors and cancellation before debit

## Working on observability

When changing telemetry or alert thresholds, follow both steps.

1. update the dashboard parser if metric names or labels changed
2. update `docs/load-test-results.md` if performance reporting changed
3. update `README.md` so the operational surface stays accurate

## Load testing and release polish

**Local measurements only.** The full Compose stack and k6 share one machine. CPU percentages reflect host contention as well as gateway efficiency. These runs do not estimate production capacity.

Local stress testing is paused. Preserve the [baseline](docs/baseline-perf.md) and [historical measurements](docs/load-test-results.md). Report received throughput, CPU cost and transport reliability separately. If new measurements are authorized, use distinct result directories and record the topology, profile, identity, active rules and threshold exits. Horizontal scaling needs multi-host infrastructure.

Use the [walkthrough guide](docs/loom-demo-script.md) for a demo. Only publish links that have been verified.
