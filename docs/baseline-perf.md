# Baseline performance

**Local measurements only.** The full Compose stack and k6 share one machine. CPU percentages reflect host contention as well as gateway efficiency. These runs do not estimate production capacity.

**PASS — Consolidation implemented, throughput/CPU improved.** The [controlled implementation comparison](load-test-results.md#controlled-implementation-verification) used a fixed quota denial and bypassed Redis. The Group 8 run below predates consolidation. No new 30-second live baseline was measured after that change. The 20-second controlled runs use a different workload.

**Transport reliability: FAIL — known limitation.** Both variants reached 100% event-loop utilization at 200 VUs. Spike transport errors stayed near 5,200 despite higher throughput, suggesting a possible additional resource constraint. Load testing is paused. Valid horizontal scaling tests require multi-host infrastructure. See the [final verdict](load-test-results.md#final-load-test-verdict).

## Group 8 repeat

On 14 December 2026, the rebuilt gateway completed 2,505 attempts at 83.41 requests/s with 89 successes, 2,416 quota blocks and zero unexpected outcomes. The 10-VU baseline exited 0. Median latency was 63.25 ms, p95 was 341.48 ms and p99 was 520.92 ms. Redis grew by 3,160 bytes. See the [full comparison and environment details](load-test-results.md#group-8-cancellation-repeat).

## Group 7 repeat with strict transport checks

On 14 December 2026 at 04:01:39 UTC the same 10-VU profile finished with exit 0. Of 2,753 attempts, 89 returned 2xx and 2,664 returned 429 (96.77%). There were zero transport errors and zero unexpected HTTP responses. Throughput was 91.68 attempts/s. Median latency was 72.47 ms, p95 was 331.10 ms, p99 was 427.20 ms and the maximum was 975.84 ms. Redis used 1,329,128 bytes before and 1,351,816 after (+22,688). The stack was already warm. The throughput difference between runs cannot be attributed to the harness change. See [repeat measurements](load-test-results.md#group-7-repeat).

## Original baseline

On 14 December 2026, ten k6 virtual users sent authenticated reads to `GET /api/v1/admin/rules` for 30 seconds on the local RateForge Compose network. The baseline used the same request code, timeout, summary format and distributed forwarded IPs as the burst run. Only the profile name and concurrency changed. This run used k6 v2.4.0 in place of the originally suggested autocannon so the percentiles and status counts are directly comparable.

| Attempts | 2xx | 429 | Other errors | Requests/s | p50 | p95 | p99 | Maximum |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1,423 | 89 | 1,334 (93.75%) | 0 (0%) | 47.32 | 179.66 ms | 389.11 ms | 611.17 ms | 1,353.85 ms |

Redis `used_memory` rose from 1,145,864 to 1,335,096 bytes (+189,232 bytes). These are whole-instance samples taken around the run. The initial increase includes any warm-up allocations. A single pair of samples cannot establish a leak.

The gateway logged 89 HTTP 200 responses and 1,334 HTTP 429 responses, exactly matching the client. All virtual users shared one authenticated account. The active `smoke-default` token bucket started at 60 tokens and refilled at one token per second. The 89 successful reads are consistent with that budget. The 93.75% non-2xx rate consists entirely of intentional quota blocks. The latency distribution includes those blocks.

If a repeat is authorized, use a temporary sibling of [burst.js](../load-tests/burst.js) with `vus: 10`, the unchanged 30-second duration and a distinct scenario, profile tag and summary name. Archive the output and remove only the temporary script. Use a fresh admin identity and the [same environment and measurement method](load-test-results.md). The run completed at 03:44:15 UTC.
