import { AlgorithmType, REDIS_KEY_PREFIX } from '@rateforge/types';

import { getAlgorithm } from '../algorithms/factory';
import { createRedisClient } from '../redis/client';

import type { RateLimiterAlgorithm } from '../algorithms/interface';
import type { RateLimitRequest, RateLimitResult, RuleConfig } from '@rateforge/types';

// Used until the first shared Redis snapshot is loaded.
let activeRules: RuleConfig[] = [
  {
    id: 'default',
    description: 'Default rule — 60 requests per minute per client',
    endpointPattern: '*',
    windowMs: 60_000,
    maxRequests: 60,
    algorithm: AlgorithmType.TOKEN_BUCKET,
    enabled: true
  }
];

let generations = new Map<string, string>();

export function setRules(rules: RuleConfig[], nextGenerations = new Map<string, string>()): void {
  generations = nextGenerations;
  algorithmCache.clear();
  activeRules = rules;
}

/**
 * Return a new array. Its rule objects are shared and must be treated as read-only.
 */
export function getRules(): RuleConfig[] {
  return [...activeRules];
}

/**
 * Scan for the client ID as a key segment across rules and generations.
 * Use user ID for account budgets and IP for anonymous budgets. Other segments
 * can also match. SCAN COUNT is a hint. DEL receives each returned batch.
 * Clear this process’s entire rule-keyed algorithm cache after the scan.
 * @returns The number of Redis keys actually deleted.
 */
export async function resetLimit(clientId: string): Promise<number> {
  const redis = createRedisClient();

  // Sanitise to prevent glob injection in the SCAN pattern
  const safeClient = clientId.replace(/[*?[\]]/g, '\\$&');
  const pattern    = `${REDIS_KEY_PREFIX}:*:${safeClient}:*`;

  let cursor        = '0';
  let totalDeleted  = 0;
  const BATCH_SIZE  = 100;

  do {
    const [nextCursor, keys] = await redis.scan(
      cursor,
      'MATCH', pattern,
      'COUNT', BATCH_SIZE
    );

    cursor = nextCursor;

    if (keys.length > 0) {
      // DEL accepts multiple keys in a single call — no need to pipeline here.
      const deleted = await redis.del(...keys);
      totalDeleted += deleted;
    }
  } while (cursor !== '0');

  // Instances are keyed by rule, so there is no client-specific cache entry.
  algorithmCache.clear();

  console.info(
    `[rate-limit-service] resetLimit: deleted ${totalDeleted} key(s) for client "${clientId}"`
  );

  return totalDeleted;
}

/**
 * Filter enabled rules by method. Look for the longest matching prefix for
 * the requested tier before trying a tierless rule. A wildcard matches any path.
 */
function matchRule(req: RateLimitRequest): RuleConfig | undefined {
  const method = req.method.toUpperCase();
  const enabled = activeRules.filter(
    (rule) => rule.enabled && (rule.method === undefined || rule.method.toUpperCase() === method)
  );

  // Sort by endpointPattern length descending so specific routes ('/api/v1/a')
  // are evaluated before wildcards ('*') or shorter prefixes ('/api').
  const sorted = [...enabled].sort((a, b) => {
    if (a.endpointPattern === '*') return 1;
    if (b.endpointPattern === '*') return -1;
    return b.endpointPattern.length - a.endpointPattern.length;
  });

  const tierMatch = sorted.find(
    (r) =>
      r.clientTier === req.identity.tier &&
      (r.endpointPattern === '*' || req.endpoint.startsWith(r.endpointPattern))
  );
  if (tierMatch) return tierMatch;

  return sorted.find(
    (r) =>
      !r.clientTier &&
      (r.endpointPattern === '*' || req.endpoint.startsWith(r.endpointPattern))
  );
}

/**
 * Keys start with rateforge:rl and optionally generation:<uuid>. The remaining
 * segments are rule ID, user ID, IP or @account, then the colon-normalized path.
 * Changing these segments forks existing budgets. See ADR 001 before migration.
 */
function buildKey(req: RateLimitRequest, ruleId: string): string {
  const sanitised = req.endpoint.replace(/\//g, ':').replace(/^:/, '');
  const { userId, ip } = req.identity;
  const scope = userId === 'anonymous' ? ip : '@account';
  const generation = generations.get(ruleId);
  const prefix = generation ? `${REDIS_KEY_PREFIX}:generation:${generation}` : REDIS_KEY_PREFIX;
  return `${prefix}:${ruleId}:${userId}:${scope}:${sanitised}`;
}

/**
 * In-memory algorithm instances keyed by ruleId, backed by AlgorithmFactory.
 */
const algorithmCache = new Map<string, RateLimiterAlgorithm>();

function getOrCreateAlgorithm(rule: RuleConfig): RateLimiterAlgorithm {
  const cached = algorithmCache.get(rule.id);
  if (cached) return cached;

  const instance = getAlgorithm(rule, createRedisClient());
  algorithmCache.set(rule.id, instance);
  return instance;
}

/**
 * Evaluate the rule selected from the active snapshot. The matched rule
 * chooses the algorithm. An unmatched request is allowed with unlimited
 * quota and no rule ID. Redis failures propagate to the HTTP handler.
 */
export async function checkLimit(
  req: RateLimitRequest
): Promise<RateLimitResult> {
  const rule = matchRule(req);

  if (!rule) {
    return {
      allowed: true,
      limit: Infinity,
      remaining: Infinity,
      resetAt: req.timestamp + 60_000,
      ruleId: undefined,
      reason: 'NO_RULE_MATCHED'
    };
  }

  const key = buildKey(req, rule.id);
  const algorithm = getOrCreateAlgorithm(rule);

  const result = await algorithm.check(key, 1);

  return {
    ...result,
    ruleId: rule.id
  };
}
