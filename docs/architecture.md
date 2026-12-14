# RateForge architecture

The gateway owns public HTTP routing and rule publication. The limiter owns quota decisions. Redis holds shared state. The [dashboard](../packages/dashboard/src/) and [SDK](../packages/sdk/src/index.ts) use the gateway. The downstream application runs separately.

```mermaid
flowchart LR
    Client[Browser or SDK] -->|HTTP| Gateway[API gateway]
    Gateway -->|Allowed proxy traffic| App[Downstream application]
    Gateway -->|Signed policy or quota check| Limiter[Rate limiter]

    subgraph Redis[Redis]
        Lists[(IP lists)]
        Counters[(Quota counters)]
        Rules[(Active rule snapshot)]
        Updates[Rule update channel]
    end

    Limiter -->|Check policy| Lists
    Limiter -->|Check and debit quota| Counters
    Gateway -->|Seed or replace rules| Rules
    Gateway -->|Publish change| Updates
    Updates -.->|Notify replicas| Limiter
    Limiter -->|Reload rules| Rules
```

## Request paths

The [gateway route order](../packages/api-gateway/src/app.ts) determines which identity and checks apply.

| Path                                                                              | Identity and decision                                                                                                                                                                                             |
| --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Health, readiness and metrics                                                     | Local handlers run before proxy policy. Restrict access at the network boundary.                                                                                                                                  |
| `POST /api/v1/admin/login`                                                        | Exchanges the passphrase for a seven-day admin JWT before admin policy.                                                                                                                                           |
| Other [admin routes](../packages/api-gateway/src/controllers/admin.controller.ts) | Verify JWT and admin privileges, apply policy, then dispatch. Unknown admin paths stay local.                                                                                                                     |
| `POST /api/v1/check`                                                              | Verify the bearer token and forward the submitted identity and endpoint for a quota-only check. The caller supplies the subject. Read `allowed` even on HTTP 200. This call can consume quota and skips IP lists. |
| Remaining proxy traffic                                                           | Apply policy before forwarding. Generic requests use anonymous IP identity by default. A bearer header here does not authenticate the downstream user.                                                            |

The gateway trusts proxy headers. Restrict direct access and have the trusted edge overwrite forwarding headers. Enforce application authentication downstream. Internal requests use shared-secret HMAC signatures covering service, timestamp, method and request target including query. The body is outside that signature. Protect the [limiter](../packages/rate-limiter/src/index.ts) with private networking and secure transport.

## Policy and failures

The [gateway client](../packages/api-gateway/src/services/rate-limiter.client.ts) sends one `POST /api/v1/policy/check`. The [policy service](../packages/rate-limiter/src/services/policy.service.ts) checks both Redis sets in parallel. A blacklist hit wins and produces a gateway 403. Otherwise a whitelist hit bypasses quota. A quota denial produces 429 and `Retry-After`. A request allowed by policy can still fail downstream.

Enabled rules match the method when constrained, then the endpoint prefix or `*`. Tier-specific matches precede general matches, with longer prefixes first within each group. The rule selects the algorithm. An unmatched request spends nothing. Unlimited remaining quota crosses JSON as `null` and [decodes](../packages/types/src/index.ts) to `Infinity` in the SDK.

Proxy enforcement can fail open on dependency errors. An allowed response alone cannot prove a debit. Correlate request IDs, policy errors and metrics. See the [deployment checks](deployment-runbook.md#validate-service-and-policy) and [failure decision](adr/004-fail-open-on-redis-outage.md).

## Rule publication and convergence

1. The [gateway loader](../packages/api-gateway/src/config/rules-loader.ts) validates the bootstrap file and seeds `rateforge:rules:active` only when absent. Restarting with a different file leaves existing Redis state intact.
2. An admin POST replaces the complete rule set. The writer validates a nonempty collection with unique IDs and derives generation metadata from the current snapshot. A Redis script checks the exact prior value before writing and publishing on `rateforge:rules:update`. A conflicting writer retries against fresh state. Concurrent replacements do not merge independent edits.
3. Replicas reload on startup, subscription recovery and notifications. The [limiter store](../packages/rate-limiter/src/config/rules-store.ts) also reconciles every five seconds. A missed message can delay convergence. Publication does not synchronously update all readers.

## Counter keys and generations

The [quota service](../packages/rate-limiter/src/services/rate-limit.service.ts) builds keys in these forms.

```text
rateforge:rl:<ruleId>:<userId>:<scope>:<endpoint>
rateforge:rl:generation:<uuid>:<ruleId>:<userId>:<scope>:<endpoint>
```

Scope is the IP for `anonymous` and `@account` for other identities. Slashes become colons and one leading colon is removed. Different concrete endpoints under one prefix can therefore use different counters. Lua keeps each counter decision and debit atomic. The [token bucket](../packages/rate-limiter/src/algorithms/token-bucket.lua) tracks refill over elapsed milliseconds. List checks and snapshot reads are separate operations.

Unchanged bootstrap budgets can retain the original key form. A new rule or a change to algorithm, request limit, window or effective burst capacity gets a fresh `counterGeneration`. Effective burst defaults to the request limit. This isolates incompatible data, including a fixed-window to token-bucket switch under one ID. Other edits preserve the generation. Reset scans matching key segments across generations and deletes matches in batches. It can overlap concurrent requests and clears the handling process’s algorithm cache.

See [ADR 001](adr/001-redis-for-counters.md) and the [mandatory upgrade order](deployment-runbook.md#upgrade-order). For measured efficiency and the known local transport ceiling, see the [load verdict](load-test-results.md#final-load-test-verdict).
