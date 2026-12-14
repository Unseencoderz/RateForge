# Load test results

**Local measurements only.** The full Compose stack and k6 share one machine. CPU percentages reflect host contention as well as gateway efficiency. These runs do not estimate production capacity.

**14 December 2026 · Local Docker Desktop Compose project `rateforge` · k6 v2.4.0**

## Final load-test verdict

**Efficiency: PASS.** Consolidation increased received throughput and reduced gateway CPU time per completion in all four [paired comparisons](#controlled-implementation-verification).

**Transport reliability: FAIL — known limitation.** The local stack hit a capacity ceiling under the tested burst and spike profiles. Spike transport failures stayed near 5,200 across Group 8 and both consolidated runs (5,209 of 18,683, 5,229 of 29,994 and 5,190 of 37,378 attempts). Throughput improved while the absolute failure count barely changed. The earlier Group 7 run had 5,722 failures, so 5,200 is an observed cluster for this workload, not a fixed connection limit.

The pattern suggests a connection or other shared-resource constraint may contribute alongside CPU saturation. Status 0 alone cannot identify the cause. The controlled 200-VU trials also reached 100% event-loop utilization. No single cause has been confirmed.

**Disposition: documented, investigation paused.** Horizontal scaling is recommended future work. A valid test requires multi-host infrastructure with an independent load generator and gateway replicas on separate hosts. Hold offered traffic constant and compare delivered throughput, errors by cause, socket and queue usage, and per-replica CPU and loop delay. The co-located runs cannot establish production capacity or predict scaling gains.

## Consolidated policy endpoint

**PASS — Consolidation implemented, throughput/CPU improved.** The gateway now sends a single signed `POST /api/v1/policy/check`. The limiter reads both Redis lists concurrently, treats each failed lookup independently as a non-match, gives the blacklist precedence and skips quota for either list match. A disconnect detected before quota prevents a new debit. The gateway still fails open on policy service errors. The three-second HTTP timeout now covers the combined call. A submitted Redis command cannot be rolled back on disconnect. The SDK still uses the quota-only `/api/v1/check`.

**200-VU transport-error reliability: FAIL — known limitation.** All four controlled 200-VU runs reached 100% event-loop utilization and exited 99. A lower cost per completion lets the gateway serve more traffic while it remains saturated.

### Controlled implementation verification

The previous image was no longer available after replacement. Both variants used the rebuilt image. For the three-call control only, the test process called the existing signed list clients in parallel, then the quota client. The one-call variant used the actual gateway policy client without overrides. An isolated fixture verified request signatures and paths, returned negative list decisions and always denied quota. Each pair used fresh containers. Pair B reversed the order. The same machine hosted the live stack and test containers. The fixture isolates HTTP overhead and excludes Redis execution.

| VUs | Pair | Calls | Received/s | Gateway CPU ms/completion | Loop delay p99 ms | Transport errors | Attempts |
| ---: | :---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | A | 3 | 145.40 | 8.33 | 57.93 | 0 | 2,915 |
| 10 | A | 1 | 226.50 | 5.19 | 53.38 | 0 | 4,533 |
| 10 | B | 1 | 209.20 | 5.53 | 78.58 | 0 | 4,189 |
| 10 | B | 3 | 63.22 | 18.98 | 146.80 | 0 | 1,271 |
| 200 | A | 3 | 145.87 | 8.34 | 299.63 | 852 (16.18%) | 5,267 |
| 200 | A | 1 | 243.12 | 4.80 | 191.23 | 852 (10.42%) | 8,179 |
| 200 | B | 1 | 221.35 | 5.26 | 235.14 | 882 (11.66%) | 7,565 |
| 200 | B | 3 | 50.77 | 22.56 | 540.54 | 1,002 (39.26%) | 2,552 |

The 10-VU runs lasted 20 seconds and the 200-VU runs lasted 30 seconds. Received/s counts intentional 429 responses that reached k6. CPU time uses gateway process CPU divided by 429 finishes during the profiling interval. Undici appeared in 41.56–44.03% of active V8 samples with three calls at 200 VUs and 27.02–27.57% with one. Both three-call controls in pair B were unusually slow. The direction of the efficiency effect repeated in all pairs, but its magnitude varied. Pair A had exactly 852 transport failures on each path despite a lower error percentage with one call.

The limiter was deployed before the gateway. The live probes verified unsigned policy rejection (401), blacklist precedence (403), whitelist bypass (200 without a remaining header), a first ordinary debit of one token and a quota-only SDK request despite list membership. The socket fixture observed a single policy connection close without forwarding or false fail-open. Local evidence is in `load-tests/results/policy-20261214/`.

### Redis-backed verification after consolidation

The live Compose gateway, limiter and Redis handled the original burst (200 VUs, 30 seconds) and spike (up to 500 VUs, 140 seconds) twice on 14 December 2026, 05:21–05:29 UTC. Each profile used a fresh authenticated account. All four exited 99. Every unexpected outcome was a transport error. No unexpected HTTP status reached k6. Requests/s includes all attempts. Received/s counts 2xx and 429 responses.

| Profile | Attempts | Requests/s | Received/s | 2xx | 429 | Transport errors | p50 / p95 / p99 ms | Redis bytes before → after |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Burst A | 3,566 | 116.26 | 89.27 | 88 | 2,650 (74.31%) | 828 (23.22%) | 516 / 5,003 / 5,076 | 1,451,280 → 1,454,792 |
| Burst B | 6,497 | 212.10 | 205.64 | 89 | 6,210 (95.58%) | 198 (3.05%) | 681 / 2,333 / 5,000 | 1,444,808 → 1,441,128 |
| Spike A | 29,994 | 214.27 | 176.91 | 197 | 24,568 (81.91%) | 5,229 (17.43%) | 576 / 1,931 / 5,000 | 1,454,792 → 1,443,848 |
| Spike B | 37,378 | 267.00 | 229.92 | 197 | 31,991 (85.59%) | 5,190 (13.89%) | 511 / 1,060 / 5,000 | 1,441,128 → 1,447,000 |

The limiter recorded 3,243 and 6,491 completed policy requests during burst and 25,387 and 32,979 during spike. Separate list and quota endpoint counters did not increase. Allowed admin reads also called the rules endpoint. No gateway fail-open events appeared for the measured IDs. No sustained Redis memory increase was visible.

Each burst missed one gateway probe. The two spikes missed four and three probes respectively. Docker marked the gateway unhealthy for 67 and 31 seconds before recovery without restarts. See the [final verdict](#final-load-test-verdict) for the capacity limitation and conditions for future testing.

Raw k6 summaries, Prometheus snapshots, memory samples and health histories are under `load-tests/results/policy-live-a/` and `load-tests/results/policy-live-b/`. Docker transitions are in `load-tests/results/policy-20261214/events.txt`.

## Group 9 controlled comparison

**Historical experiment, before implementation.** This comparison informed the [single-call implementation](#consolidated-policy-endpoint). With 200 virtual users (VUs), the one-call experiment delivered 46–63% more responses per second in the paired comparisons. Gateway CPU time per completed response fell 36–42%. Transport reliability still failed in every 200-VU run. Error rates improved in pair A and worsened in pair B.

The live stack stayed running on the same machine. A separate Docker network hosted k6, a fresh copy of the Group 8 gateway image and a controlled HTTP server for each trial. Docker reported four virtual CPUs. We exercised the authenticated admin rules route with distributed forwarded IPs, a five-second timeout, the standard k6 thresholds and identical logging. The server verified internal signatures, returned false for both lists and always denied quota. Every response received by k6 was the intended 429. No real Redis operation or downstream handler ran in this comparison.

The three-call variant used both parallel list requests followed by the quota POST. In the one-call process only, the two list methods resolved false locally and the same signed POST remained. This estimates the benefit of removing two HTTP round trips. It omits the cost of evaluating real lists inside a combined endpoint. The temporary overrides skipped list evaluation and must never be deployed. The subsequent production endpoint evaluates both lists in the limiter.

Each variant ran twice per load, in reverse order for pair B. The 10-VU runs lasted 20 seconds and 200-VU runs lasted 30 seconds. Rows follow execution order. Received/s counts client-observed 429s over total k6 runtime. Latency includes failed attempts.

| VUs | Pair | Calls | Attempts | Received/s | Transport errors | p50 ms | p95 ms | CPU ms/completion | Loop delay p99 ms | Undici samples |
| ---: | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | A | 3 | 3,184 | 159.01 | 0 | 50.63 | 114.93 | 7.57 | 63.90 | 41.25% |
| 10 | A | 1 | 4,401 | 219.80 | 0 | 38.24 | 76.21 | 5.36 | 58.13 | 27.49% |
| 10 | B | 1 | 4,227 | 211.11 | 0 | 40.67 | 82.46 | 5.59 | 65.44 | 28.09% |
| 10 | B | 3 | 3,308 | 165.21 | 0 | 52.17 | 107.32 | 7.29 | 55.74 | 40.56% |
| 200 | A | 3 | 5,388 | 151.30 | 810 (15.03%) | 382.23 | 4,999.80 | 8.02 | 390.07 | 41.57% |
| 200 | A | 1 | 8,297 | 246.92 | 834 (10.05%) | 218.28 | 4,991.26 | 4.69 | 278.92 | 26.76% |
| 200 | B | 1 | 7,817 | 230.90 | 846 (10.82%) | 222.75 | 4,997.50 | 5.04 | 278.92 | 26.67% |
| 200 | B | 3 | 5,272 | 158.09 | 456 (8.65%) | 757.16 | 4,999.75 | 7.86 | 473.96 | 41.12% |

Gateway profiling started on the first request and covered the nominal load interval. CPU cost divides process user and system CPU time, including abandoned work, by gateway 429 finishes during that window. k6 also counts the drain period. V8 sampled every 2 ms. Undici percentages count non-idle samples with a Node HTTP client frame anywhere on the stack. At 200 VUs JWT verification appeared in about 20% of three-call and 31% of one-call samples. Relative share alone cannot establish increased absolute cost. Node event-loop utilization reached 100% in all four 200-VU runs. Delay was sampled at 10 ms resolution.

The throughput and CPU effects repeated in both orders. Two trials per variant cannot establish the effect on transport failures or predict production capacity. See the subsequent [implementation and live verification](#consolidated-policy-endpoint).

Local evidence in `load-tests/results/group9-20261214/` includes the runner, fixture, k6 script, JSON summaries, endpoint counts, V8 profiles and analysis script. Four-second smoke checks were excluded.

## Group 8 cancellation repeat

On 14 December 2026, 04:41–04:50 UTC, the rebuilt gateway ran the same four profiles and thresholds against the existing limiter and Redis. Recreating the gateway reset its in-memory metrics. An initial run used a different Compose signing secret from the running limiter, causing internal 401s and gateway 500s. That run was stopped and excluded. The gateway was recreated with the live limiter's secret via a process override. An authenticated preflight returned 200 with 59 of 60 tokens left. The local environment file remains unchanged, so check secret consistency before recreating one service.

| Profile | Exit | Attempts | Req/s | p50 ms | p95 ms | p99 ms | Max ms | 2xx | 429 | Transport errors | Redis bytes before → after |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Baseline | 0 | 2,505 | 83.41 | 63.25 | 341.48 | 520.92 | 1,047.61 | 89 | 2,416 (96.45%) | 0 | 1,356,064 → 1,359,224 |
| Burst | 99 | 2,320 | 74.74 | 1,740.38 | 5,032.27 | 5,238.89 | 5,348.26 | 89 | 1,409 (60.73%) | 822 (35.43%) | 1,338,752 → 1,361,664 |
| Sustained | 0 | 14,296 | 47.50 | 31.18 | 101.03 | 570.97 | 1,602.14 | 358 | 13,938 (97.50%) | 0 | 1,361,664 → 1,338,536 |
| Spike | 99 | 24,582 | 175.58 | 781.38 | 2,962.51 | 5,000.41 | 5,048.45 | 182 | 19,191 (78.07%) | 5,209 (21.19%) | 1,359,008 → 1,349,784 |

All unexpected outcomes were transport errors. Burst worsened by 15.64 percentage points and spike improved by 9.44 points compared with Group 7. A single repeat with opposing changes and different initial gateway state cannot establish a capacity gain. Burst missed one health probe and spike missed four. Docker marked the gateway unhealthy for 65 seconds before recovery without restarting. Gateway CPU sampled 110.49% during burst and 112.60% and 105.38% during the spike hold. Redis settled at 1,329,312 bytes.

| Profile | Gateway 200 / 429 | Aborted | Attempts without terminal event | Blacklist / whitelist completions | Quota completions | Aborted IDs with list but no quota completion | Aborted IDs with quota completion |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Burst | 89 / 1,410 | 584 | 237 | 2,051 / 2,047 | 1,773 | 281 | 274 |
| Spike | 182 / 19,193 | 834 | 4,373 | 20,179 / 20,160 | 19,916 | 270 | 541 |

No fail-open events appeared for the four valid profiles. Group 7 limiter logs showed a completed quota check for every ID with a completed list lookup. Group 8 had 551 list IDs without a completed quota check, all associated with gateway aborts. Missing completions do not prove how many Redis operations were avoided. Cancellation cannot undo completed work.

Local evidence is in `load-tests/results/group8-valid-20261214/`. The separate `group8-20261214/` directory contains Jest traces, the HTTP fixture and the excluded load attempt.

## Group 7 repeat

The [shared harness](../load-tests/lib/common.js) now accepts only 2xx and 429, disables redirects and counts status 0 as both a transport error and an unexpected outcome. These categories overlap. Any transport error fails the local run. Unexpected outcomes must stay below 1%, checks must exceed 99%, auth failures must be zero and 5xx must stay below 2%. There is no latency threshold.

### Controlled failure injection

Real k6 requests to a temporary HTTP server on the Compose network produced the following results. Each four-request case ran separately. The redirect pointed to a 200 endpoint.

| Case | Attempts per case | Unexpected | Transport | Checks passed | Exit |
| --- | ---: | ---: | ---: | ---: | ---: |
| 200, 429, alternating 200/429 | 4 | 0 | 0 | 100% | 0 |
| 302, 401, 403, 404, 500, 503 | 4 | 4 | 0 | 0% | 99 |
| Socket closed, 1.5 s response with 500 ms timeout | 4 | 4 | 4 | 0% | 99 |
| One dropped connection and 199 successes | 200 | 1 | 1 | 99.5% | 99 |

The final case failed only the zero-transport threshold. The built-in HTTP failure rate matched the unexpected rate in all cases.

### Live Compose repeat

On 14 December 2026 from 04:01 to 04:10 UTC, k6 repeated the original profiles against the same warm stack with fresh admin identities and the same five-second timeout. All unexpected outcomes were status 0. No unexpected HTTP status was received. Throughput and latency include failed attempts.

| Profile | Exit | Attempts | Req/s | p50 ms | p95 ms | p99 ms | Max ms | 2xx | 429 | Transport errors | Redis bytes before → after |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Baseline | 0 | 2,753 | 91.68 | 72.47 | 331.10 | 427.20 | 975.84 | 89 | 2,664 (96.77%) | 0 | 1,329,128 → 1,351,816 |
| Burst | 99 | 4,305 | 141.61 | 440.31 | 5,000.63 | 5,023.14 | 5,078.48 | 86 | 3,367 (78.21%) | 852 (19.79%) | 1,331,344 → 1,348,960 |
| Sustained | 0 | 14,273 | 47.42 | 28.64 | 176.85 | 446.46 | 1,959.14 | 359 | 13,914 (97.48%) | 0 | 1,328,488 → 1,312,864 |
| Spike | 99 | 18,683 | 133.47 | 871.68 | 3,164.15 | 5,001.07 | 5,021.63 | 177 | 12,784 (68.43%) | 5,722 (30.63%) | 1,312,864 → 1,357,728 |

Gateway logs matched baseline and sustained receipts. Burst logged 86 successes, 3,369 blocks and 688 aborts. Spike logged 177 successes, 12,786 blocks and 772 aborts. Each logged two more blocks than k6 received. The gaps between attempts and recorded terminal events were 162 and 4,948 respectively. No fail-open events were observed for these request IDs. The limiter recorded 4,143 burst and 13,735 spike completions on each of the three policy endpoints. Aggregate counts cannot identify which disconnected requests consumed quota.

Burst missed one gateway probe. Spike missed four consecutive probes and Docker marked the gateway unhealthy for 66 seconds before recovery without restart. During the 500-VU hold a Docker sample showed gateway CPU at 100.67%, limiter at 67.29% and Redis at 8.10%. Tail latency near five seconds suggests timeout pressure. Status 0 alone cannot distinguish timeouts from other connection failures. The spike error rate exceeded the original 21.26% residual. Redis settled to 1,337,256 bytes, while gateway per-IP series grew from 22,843 to 40,894.

Local evidence in `load-tests/results/group7-20261214/` includes fixture and profile JSON, exit codes, memory samples, Prometheus snapshots, gateway event counts, CPU sample and Docker health history.

## Original run

Burst and spike exposed failed requests even though every original k6 threshold passed. Sustained traffic had no unexpected responses. The gateway recovered from four consecutive health probe timeouts without restarting.

## Results

Each row covers authenticated `GET /api/v1/admin/rules` requests over the Compose network. Latencies are k6 `http_req_duration` in milliseconds across all attempts, including blocks and failed requests. Throughput counts all attempts. Errors are the residual after subtracting 2xx and 429 counts from total attempts. No run recorded a 401, 403 or 5xx. The summaries lack a per-error breakdown, so the residual cannot be attributed entirely to timeouts.

| Profile | Attempts | Req/s | p50 ms | p95 ms | p99 ms | Max ms | 2xx | 429 blocks | Other errors |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Baseline | 1,423 | 47.32 | 179.66 | 389.11 | 611.17 | 1353.85 | 89 | 1,334 (93.75%) | 0 (0.00%) |
| Burst | 2,277 | 74.03 | 1540.44 | 5005.80 | 5022.19 | 5065.53 | 87 | 1,530 (67.19%) | 660 (28.99%) |
| Sustained | 13,894 | 46.17 | 35.14 | 285.43 | 686.60 | 2341.76 | 359 | 13,535 (97.42%) | 0 (0.00%) |
| Spike | 25,733 | 183.82 | 702.85 | 1932.46 | 5000.65 | 5024.65 | 177 | 20,084 (78.05%) | 5,472 (21.26%) |

## Redis memory

Whole-instance `INFO memory` samples in bytes, taken around each run after scraping both services.

| Profile | Before | After | Change |
| --- | ---: | ---: | ---: |
| Baseline | 1,145,864 | 1,335,096 | +189,232 |
| Burst | 1,335,096 | 1,336,976 | +1,880 |
| Sustained | 1,336,976 | 1,318,104 | -18,872 |
| Spike | 1,338,576 | 1,349,824 | +11,248 |

The initial run added 189,232 bytes. After spike, Redis settled to 1,329,352 bytes, below the baseline endpoint. The largest Redis-reported peak since startup was 1,366,680 bytes. These samples show no continued growth under this single-account test. The gateway's per-IP blocked-client series grew from 0 to 22,843 across the session. That growth increases scrape size and warrants checking metric retention separately from Redis.

## Findings

- **Burst.** Throughput rose from 47.32 to 74.03 attempts/s while p95 rose from 389 ms to 5,006 ms, near the five-second timeout. Gateway request IDs showed 592 aborts, 102 completed 200s and 1,556 completed 429s. The gateway logged 15 fail-open decisions after internal calls were aborted. Fourteen completed with HTTP 200 and one was aborted. k6 received only 87 successes. Server completion and client receipt diverged under load.
- **Sustained.** All 13,894 attempts were accounted for. The 359 approvals fit a starting balance of 60 and a refill of one token per second over five minutes. Even with a 35 ms median, p99 reached 687 ms and the maximum reached 2.34 seconds.
- **Spike.** The p99 reached five seconds. Gateway logs showed 177 successes, 20,085 blocks and 904 aborts, leaving 4,567 client attempts without a matching completion or abort in the captured logs. This gap merits transport and queue tracing. At 03:51:15 UTC, one Docker sample showed gateway CPU at 114.77%, limiter at 72.21% and Redis at 6.20%. A single sample cannot isolate the bottleneck.
- **Availability.** Four gateway Docker probes exceeded five seconds between 03:50:42 and 03:52:33 UTC. Docker marked the gateway unhealthy. After load drained, all four containers were healthy, the gateway reported zero restarts and its readiness endpoint returned 200.
- **Original threshold blind spot.** All three repository profiles exited zero with a 100% check rate. The old checks accepted status 0 because it was below 500 and differed from 401 and 403. They also accepted other unexpected 4xx responses. Group 7 corrected this for subsequent runs.

## Method and reproduction

These are records of local experiments. The result directories may be absent from a fresh checkout. Load testing is paused. If a future run is authorized, archive each summary before the next run of that profile. A regular admin login always returns the same admin identity. Minting another token for it will not create a fresh budget. Use separate disposable accounts for a comparable experiment. Attempts include status 0. Received responses count 2xx and 429 for these profiles.

The existing Compose containers were stopped. They were resumed with their existing volume and rules. One k6 container ran at a time on `rateforge-net`, targeting `http://api-gateway:3000`. Each run used a distinct short-lived admin JWT with a fresh user ID. All VUs in that run shared one account and endpoint. The active `smoke-default` rule used a 60-token bucket and 60,000 ms window. Changing forwarded IPs does not split an authenticated account's budget. These figures characterize a predominantly blocked admin route, not general downstream throughput.

1. Use the [10-VU baseline](baseline-perf.md) for 30 seconds.
2. Run [burst](../load-tests/burst.js) with 200 VUs for 30 seconds, [sustained](../load-tests/sustained.js) with 50 VUs and one-second sleeps for five minutes, then [spike](../load-tests/spike.js) with a 60-second ramp to 500 VUs, 45-second hold and 35-second ramp down.
3. For each run set `RF_BASE_URL` to the reachable gateway and supply a fresh admin token via `RF_BEARER_TOKEN`. Use `k6 run load-tests/<scenario>.js` from the repo root. Preserve results between runs. Scrape both services' `/metrics` and sample Redis `used_memory` before and after each profile.

Local evidence is in `load-tests/results/compose-20261214/` with four JSON summaries, gateway and limiter Prometheus snapshots, memory samples and aggregated gateway events. The scenario completion times were 03:44:50, 03:50:05 and 03:52:31 UTC, respectively.
