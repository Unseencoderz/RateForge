# RateForge walkthrough

Allow two to three minutes. Use a disposable local stack. This guide does not claim that a recording or hosted environment is available.

## Before recording

- Follow the [startup guide](../README.md#start-with-docker-compose). Confirm both readiness probes. Use a trusted browser profile with the dashboard pointing to the gateway.
- Enter the admin passphrase off camera. The dashboard saves it locally and requests a JWT. Keep credentials, login responses and browser storage out of the recording.
- Check the active rules through the gateway. A disk edit does not replace a snapshot that Redis already holds. Prepare a disposable account and ruleset before demonstrating changes.
- Open the [recorded measurements](load-test-results.md#final-load-test-verdict). Stress testing is paused. A future k6 run requires its own `RF_BEARER_TOKEN` and a reachable `RF_BASE_URL`.

**Local measurements only.** The full Compose stack and k6 shared one machine. CPU percentages reflect host contention as well as gateway efficiency. These measurements cannot predict production capacity.

## Recording sequence

1. **Overview, 30 seconds.** Show the gateway target and the five-second metrics refresh. Identify request rate, blocked traffic, latency and top blocked IPs. Explain that idle charts may be empty.
2. **Rules, 35 seconds.** Open `/rules` and show the active configuration. Explain that saving replaces the complete ruleset and that limiters reconcile from Redis. Avoid editing shared data.
3. **Request flow, 35 seconds.** Use the [architecture diagram](architecture.md). Trace an admin request through JWT checks, signed policy evaluation, list precedence and a Redis counter. Explain why a quota denial returns 429 and why the SDK can receive an HTTP 200 decision with `allowed: false`.
4. **Operations, 25 seconds.** Show `curl -fsS http://localhost:3000/ready` and `curl -fsS http://localhost:3000/metrics`. The limiter evaluates cumulative blocked traffic every minute.
5. **Performance, 30 seconds.** Show the saved three-call and single-call comparisons. The single-call path delivered more responses per second for less CPU per completion. Both saturated the event loop at 200 virtual users. Report the known transport failures and explain why scaling needs an independent load generator and multiple hosts.

After recording, clear the demo browser’s site data and restore any disposable test settings. Add a recording link to the README only after verifying that intended viewers can open it.
