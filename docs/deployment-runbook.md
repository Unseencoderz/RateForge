# Deployment runbook

Use the [architecture guide](architecture.md) to identify which calls debit quota. These procedures describe operator checks. Live Kubernetes rollout and disaster recovery remain unverified.

## Prepare the environment

- Record the current image digests, configuration versions and active rules. Take a recoverable Redis backup including the exact `rateforge:rules:active` value, counters and lists. Test recovery in isolation. An admin API export can omit internal generation metadata.
- Keep Redis and the limiter private. Restrict access to metrics, terminate TLS and make the ingress overwrite untrusted forwarding headers. Configure the same strong `JWT_SECRET` and `ADMIN_PASSPHRASE` across replicas and both Node services. Coordinate rotation to avoid mixed signatures. Check shell overrides before recreating containers.
- Point `DOWNSTREAM_TARGET_URL` at a reachable application. Inside the gateway container, localhost points at that gateway. Use a network service name or a host address reachable from Docker. Test DNS and connectivity from the gateway network.
- Build the dashboard with a browser-reachable `VITE_GATEWAY_URL`. Rebuild for URL changes. Set gateway `FRONTEND_URL` to the browser origin for CORS. Compose uses the default dashboard origin on port 4000, so pass the variable explicitly in an override for a different origin. Use a trusted browser profile because the dashboard persists settings including the passphrase.

### Compose

Follow [local setup](../README.md#start-with-docker-compose) for a fresh stack. Run `docker compose config --quiet` before startup, then `docker compose ps` and `docker compose logs --tail=100 rate-limiter api-gateway`. Redact logs before sharing. Preserve the Redis volume across restarts. The gateway must read valid bootstrap JSON even when Redis already has rules. Editing that file cannot replace existing Redis rules.

### Kubernetes

Use the intended context and namespace. Review the [manifests](../k8s/) before applying them. Supply `rateforge-secrets` securely using the [template](../k8s/secret.yaml.template) as a field reference. Configure both ConfigMaps and Services. Replace the [gateway target](../k8s/configmap-gateway.yaml) or supply the missing `rateforge-downstream:8080` service. Arrange ingress, image pull access and immutable image references. The [image workflow](../.github/workflows/build.yml) publishes images only.

The [Redis deployment](../k8s/deployment-redis.yaml) has one replica and no persistent volume. Provision durable storage and recovery or configure both services for managed Redis before depending on persistent state. Bring up Redis first. Stage application Deployments in the order below. The [limiter HPA](../k8s/hpa-limiter.yaml) needs resource metrics and covers only the limiter.

## Upgrade order

1. Freeze rule edits. Confirm the backup and keep the previous gateway running. Upgrade **all limiter readers before any gateway writers**. Previous strict schemas reject snapshots containing `counterGeneration`. Older limiters also lack `POST /api/v1/policy/check`, which can cause a newer gateway to fail open.
2. For Compose run `docker compose up -d --build --no-deps rate-limiter` with Redis already running. For Kubernetes apply the pinned limiter Deployment and run `kubectl rollout status deployment/rateforge-limiter`. Verify image IDs on every serving replica, including any added during rollout. Check readiness, active rules and signed policy handling against each replica with a compatible isolated gateway. Halt if any reader is stale or rejects the snapshot.
3. Upgrade the gateway with `docker compose up -d --build --no-deps api-gateway` or apply the pinned gateway Deployment and run `kubectl rollout status deployment/rateforge-gateway`. Repeat the checks below, then deploy the dashboard and release the edit freeze. Observe the first authorized edit across replicas.

## Validate service and policy

- Check `/health` and `/ready` on both Node services from their networks. Limiter readiness checks Redis. Gateway readiness checks Redis and limiter health. Neither proves signed policy evaluation or current rule convergence. For local defaults run `bash scripts/smoke.sh P2-M1-T4`.
- [Log in and read rules](../README.md#obtain-a-token-and-read-rules). Compare with the expected snapshot. Open `/rules` and refresh. Verify metrics at `/metrics` and inspect logs for signature errors, rule validation failures and fail-open events.
- With a disposable identity and a known finite rule, send safe requests through the protected proxy to a test downstream. Confirm an allowed response, then 429 with `Retry-After` after exhausting the budget and recovery after refill or expiry. Correlate gateway logs with the limiter policy call. A successful downstream response alone can hide a bypass. Keep [mutating integration checks](../CONTRIBUTING.md#integration-checks) on disposable data.

## Troubleshooting and rollback

For internal 401s check secret versions and clocks across replicas. For stale rules compare the Redis snapshot with each reader after refresh, inspect subscription and schema errors, and check that both services use the same Redis database. For dashboard failures inspect the built URL, browser network responses and CORS origin.

On regression freeze writes and **roll back gateways first**, retaining compatible limiter readers. Verify the previous gateway can read the active snapshot before routing traffic to it. If incompatible, drain traffic and keep a compatible pair while planning recovery. Restore the matching dashboard build if needed.

Before reverting to a strict older reader, stop writers and drain traffic. Back up current state. Restore a tested compatible pre-upgrade snapshot and matching counter state under maintenance. Account for edits, list changes and quota charges since backup before resuming. Never simply strip `counterGeneration`, which can reconnect a rule to incompatible Redis data. Validate the restored pair with the checks above before reopening traffic.

## Capacity boundary

The [local tests](load-test-results.md#final-load-test-verdict) shared one host between k6 and the stack. Consolidation improved efficiency. Transport reliability at 200 virtual users remains **FAIL**. Evaluate horizontal scaling with separate hosts and monitor connection limits before setting a production capacity target.
