# ADR 003: Use Redis Lua scripts for atomic rate limit operations

## Context

- Rate limiting requires multiple read/modify/write steps on shared counters (e.g. check current tokens, deduct tokens, set expiry).
- Performing these steps as separate Redis commands can lead to race conditions under high concurrency.
- We need strong guarantees that each request sees a consistent view of the counters to avoid both over-throttling and under-throttling.

## Decision

We will implement core rate limit operations as **Redis Lua scripts**, executed with `EVALSHA` from the rate-limiter service. Each script will perform the full algorithm step atomically (read current state, compute new state, update counters, and return the result) inside Redis.

## Consequences

- **Positive**
  - Eliminates race conditions caused by interleaved commands from different processes.
  - Reduces network round-trips by bundling logic into a single Redis call.
  - Keeps the algorithm logic close to the data, improving performance at high request volumes.
- **Negative**
  - Lua scripts add complexity to the codebase and require careful testing.
  - Debugging script errors can be harder than debugging plain TypeScript logic.
  - Some managed Redis services may impose limits on script size or execution time.


## Amendment — 2026-12-14

### Script execution and atomicity boundaries

The [token-bucket loader](../../packages/rate-limiter/src/redis/scripts.ts) caches a script SHA per Redis client and uses `EVALSHA`. A caught load or execution error falls back to `EVAL`. The `NOSCRIPT` case also evicts the cached SHA. The loader reads the [standalone Lua](../../packages/rate-limiter/src/algorithms/token-bucket.lua) when available and otherwise uses its embedded copy. Keep the two copies synchronized so packaged and source runs agree.

The [fixed window](../../packages/rate-limiter/src/algorithms/fixed-window-redis.ts) and [sliding window](../../packages/rate-limiter/src/algorithms/sliding-window-redis.ts) invoke `EVAL` directly. Each script invocation is atomic. This does not make the separate IP lookups, counter step and HTTP response a transaction or guarantee exactly-once execution after an ambiguous network error. Cancelling a request cannot reverse a script Redis has executed.
