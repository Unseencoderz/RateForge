import { REDIS_URL } from '@rateforge/config';
import { AlgorithmType, RULES_STORE_KEY, RULES_UPDATE_CHANNEL } from '@rateforge/types';
import IORedis from 'ioredis';
import { z } from 'zod';

import { markRedisError, markRedisHealthy } from '../metrics/registry';
import { createRedisClient } from '../redis/client';
import { setRules } from '../services/rate-limit.service';
import { getErrorMeta, logger } from '../utils/logger';

import type { RuleConfig } from '@rateforge/types';

const RuleConfigSchema = z
  .object({
    counterGeneration: z.string().uuid().optional(),
    id: z.string().min(1),
    description: z.string().optional(),
    clientTier: z.string().optional(),
    endpointPattern: z.string().min(1),
    method: z.string().optional(),
    windowMs: z.number().int().positive(),
    maxRequests: z.number().int().positive(),
    burstCapacity: z.number().int().nonnegative().optional(),
    algorithm: z.nativeEnum(AlgorithmType).default(AlgorithmType.TOKEN_BUCKET),
    enabled: z.boolean(),
  })
  .strict();

const RulesStoreSchema = z.array(RuleConfigSchema);

function parseStoredRules(raw: string) {
  const parsed = JSON.parse(raw) as unknown;
  return RulesStoreSchema.parse(parsed);
}

async function loadSnapshot() {
  try {
    const raw = await createRedisClient().get(RULES_STORE_KEY);
    markRedisHealthy('rules_store_load');

    if (!raw) {
      return null;
    }

    return parseStoredRules(raw);
  } catch (err) {
    markRedisError('rules_store_load');
    throw err;
  }
}

function publicRules(stored: z.infer<typeof RulesStoreSchema>): RuleConfig[] {
  return stored.map(({ counterGeneration: _counterGeneration, ...rule }) => rule);
}

export async function loadRulesFromStore(): Promise<RuleConfig[] | null> {
  const stored = await loadSnapshot();
  return stored && publicRules(stored);
}

export async function initialiseRulesFromStore(): Promise<void> {
  try {
    const rules = await loadSnapshot();
    if (!rules) {
      logger.warn({
        message: 'No shared rules found in Redis; using in-process defaults',
        event: 'rules_store.empty',
      });
      return;
    }

    const generations = new Map<string, string>();
    for (const rule of rules) {
      if (rule.counterGeneration) generations.set(rule.id, rule.counterGeneration);
    }
    setRules(publicRules(rules), generations);
    logger.info({
      message: 'Shared rules loaded from Redis store',
      event: 'rules_store.loaded',
      ruleCount: rules.length,
    });
  } catch (err) {
    logger.error({
      message: 'Failed to load shared rules from Redis store',
      event: 'rules_store.load_failed',
      ...getErrorMeta(err),
    });
  }
}

export interface RulesSubscriberHandle {
  stop: () => Promise<void>;
}

/**
 * Reload the validated snapshot after subscription, on Redis readiness and
 * on update messages. Reconcile every five seconds to recover missed events.
 */
export function startRulesSubscriber(): RulesSubscriberHandle {
  const subscriber = new IORedis(REDIS_URL, {
    maxRetriesPerRequest: null,
    retryStrategy(times: number) {
      return Math.min(times * 300, 10_000);
    },
  });

  subscriber.subscribe(RULES_UPDATE_CHANNEL, (err) => {
    if (err) {
      markRedisError('rules_subscriber');
      logger.error({
        message: 'Failed to subscribe for rule updates',
        event: 'rules_subscriber.subscribe_failed',
        ...getErrorMeta(err),
      });
      return;
    }

    void initialiseRulesFromStore();
    markRedisHealthy('rules_subscriber');
    logger.info({
      message: 'Subscribed to shared rules update channel',
      event: 'rules_subscriber.subscribed',
      channel: RULES_UPDATE_CHANNEL,
    });
  });

  const reconcile = () => void initialiseRulesFromStore();
  subscriber.on('ready', reconcile);
  subscriber.on('message', channel => {
    if (channel === RULES_UPDATE_CHANNEL) reconcile();
  });
  const timer = setInterval(reconcile, 5000);
  timer.unref();

  subscriber.on('error', (err: Error) => {
    markRedisError('rules_subscriber');
    logger.error({
      message: 'Rules subscriber connection error',
      event: 'rules_subscriber.connection_error',
      ...getErrorMeta(err),
    });
  });

  return {
    stop: async () => {
      clearInterval(timer);
      await subscriber.unsubscribe(RULES_UPDATE_CHANNEL);
      subscriber.disconnect();
    },
  };
}
