import { createRedisClient } from '../redis/client';

import { checkLimit } from './rate-limit.service';

import type { RateLimitRequest, RateLimitResult } from '@rateforge/types';

export const BLACKLIST_KEY = 'rateforge:blacklist';
export const WHITELIST_KEY = 'rateforge:whitelist';

async function isMember(key: string, ip: string): Promise<boolean> {
  if (!ip) return false;
  try {
    return (await createRedisClient().sismember(key, ip)) === 1;
  } catch {
    // A failed lookup must not discard a successful decision from the other list.
    return false;
  }
}

/**
 * Check both lists concurrently. Blacklist wins, then whitelist bypasses
 * quota. Return undefined if the connection is gone before quota evaluation.
 */
export async function checkPolicy(
  request: RateLimitRequest,
  disconnected: () => boolean,
): Promise<RateLimitResult | undefined> {
  if (disconnected()) return;
  const { ip } = request.identity;
  const [blocked, exempt] = await Promise.all([
    isMember(BLACKLIST_KEY, ip),
    isMember(WHITELIST_KEY, ip),
  ]);

  // Redis commands already sent cannot be undone. Avoid starting a new debit.
  if (disconnected()) return;
  const resetAt = request.timestamp + 60_000;
  if (blocked) return { allowed: false, limit: 0, remaining: 0, resetAt, reason: 'BLACKLISTED' };
  if (exempt) return { allowed: true, limit: Infinity, remaining: Infinity, resetAt, reason: 'WHITELISTED' };
  return checkLimit(request);
}
