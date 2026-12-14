import { randomUUID } from 'crypto';

import { REDIS_URL } from '@rateforge/config';
import { RULES_STORE_KEY, RULES_UPDATE_CHANNEL } from '@rateforge/types';
import IORedis from 'ioredis';

import type { RuleConfig } from '@rateforge/types';

let redis: IORedis | null = null;

function getRedis(): IORedis {
  if (!redis) {
    redis = new IORedis(REDIS_URL, {
      maxRetriesPerRequest: 3,
      connectTimeout: 5_000,
    });
  }

  return redis;
}

export async function seedRulesStore(rules: RuleConfig[]): Promise<'seeded' | 'already-present'> {
  const result = await getRedis().set(RULES_STORE_KEY, JSON.stringify(rules), 'NX');

  if (result === 'OK') {
    await getRedis().publish(RULES_UPDATE_CHANNEL, 'seed');
    return 'seeded';
  }

  return 'already-present';
}

// Compare the exact snapshot used to derive generations before committing a replacement.
const replaceSnapshot = `
local current = redis.call('GET', KEYS[1])
if (current or '') ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[2])
redis.pcall('PUBLISH', ARGV[3], 'update')
return 1
`;

type StoredRule = RuleConfig & { counterGeneration?: string };

function sameBudget(left: RuleConfig, right: RuleConfig): boolean {
  return (left.algorithm ?? 'token_bucket') === right.algorithm &&
    left.maxRequests === right.maxRequests && left.windowMs === right.windowMs &&
    (left.burstCapacity ?? left.maxRequests) === (right.burstCapacity ?? right.maxRequests);
}

export async function persistRulesToStore(rules: RuleConfig[]): Promise<void> {
  const client = getRedis();
  for (;;) {
    const previous = await client.get(RULES_STORE_KEY);
    const stored: StoredRule[] = previous === null ? [] : JSON.parse(previous);
    const byId = new Map(stored.map(rule => [rule.id, rule]));
    const next = rules.map(rule => {
      const before = byId.get(rule.id);
      const counterGeneration = before && sameBudget(before, rule)
        ? before.counterGeneration
        : randomUUID();
      return { ...rule, counterGeneration };
    });
    const committed = await client.eval(
      replaceSnapshot, 1, RULES_STORE_KEY, previous ?? '', JSON.stringify(next), RULES_UPDATE_CHANNEL,
    );
    if (committed === 1) return;
  }
}
