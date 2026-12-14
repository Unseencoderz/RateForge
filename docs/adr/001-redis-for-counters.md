# ADR 001: Use Redis for distributed rate limit counters

## Context

- RateForge must enforce rate limits across multiple instances of the API gateway and rate-limiter services.
- Counters must be globally consistent and support per-client, per-endpoint limits.
- The system needs sub-millisecond counter operations to keep p99 latency low even under high throughput.
- Redis is already a common dependency in typical infrastructure stacks and is well supported in Node.js.

## Decision

We will use **Redis** as the shared data store for rate limiting counters and metadata. All rate limit algorithms (token bucket, sliding window, etc.) will read and update counters in Redis rather than in-memory or in a SQL database.

## Consequences

- **Positive**
  - Horizontal scaling is straightforward: any number of gateway or limiter instances can share the same Redis cluster.
  - Atomic operations and data structures (e.g. `INCR`, hashes, sorted sets) map naturally to rate limiting algorithms.
  - Operationally familiar technology with good hosting and monitoring options.
- **Negative**
  - The system now depends on Redis availability; outages or high latency in Redis directly impact request throughput.
  - Local development requires running Redis, adding a small setup cost.


## Amendment — 2026-12-14

### Account isolation and counter generations

The following Group 1 rollout clarification was previously inserted into the decision. It is recorded here with the subsequent implementation changes.

Authenticated requests share one budget per account, rule and endpoint across IP addresses. Their Redis keys use `@account` in the IP position. Anonymous requests keep the existing IP-based keys.

On rollout, authenticated accounts start with a fresh shared budget. Existing per-IP balances expire under their original TTLs. During a mixed-version rollout, old and new limiter instances charge separate balances until all instances use the new format.

The [key builder](../../packages/rate-limiter/src/services/rate-limit.service.ts) also supports a generation segment before the rule ID. When replacing the Redis snapshot, the [gateway writer](../../packages/api-gateway/src/config/rules-store.ts) preserves the previous generation for an unchanged algorithm, request count, window and effective burst ceiling. A new rule or a changed budget gets a new UUID. An unchanged legacy rule can still have no generation. This prevents a replacement algorithm from reading a previous algorithm’s incompatible Redis data.

The gateway seeds only a missing snapshot. Later replacements compare the exact snapshot read by the writer, retry on conflict and publish an update. Limiter readers also reload after reconnection and reconcile periodically. Follow the [reader-first upgrade order](../deployment-runbook.md#upgrade-order). Sharing state across replicas enables consistent counters but does not guarantee throughput scaling. Test-only in-memory algorithms do not share state.
