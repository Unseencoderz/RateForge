import { AlgorithmType, RULES_STORE_KEY } from '@rateforge/types';

import { createRedisClient } from '../redis/client';

import { loadRulesFromStore } from './rules-store';

const baseRule = {
  id: 'stored-default', endpointPattern: '*', windowMs: 1000, maxRequests: 1, enabled: true,
};

it('resolves an omitted stored algorithm and rejects an unknown value', async () => {
  const redis = createRedisClient();
  try {
    await redis.set(RULES_STORE_KEY, JSON.stringify([baseRule]));
    expect(await loadRulesFromStore()).toEqual([{ ...baseRule, algorithm: AlgorithmType.TOKEN_BUCKET }]);
    await redis.set(RULES_STORE_KEY, JSON.stringify([{ ...baseRule, algorithm: 'unknown' }]));
    await expect(loadRulesFromStore()).rejects.toThrow();
  } finally {
    await redis.del(RULES_STORE_KEY);
  }
});
