import { jest } from '@jest/globals';
import { BLACKLIST_KEY, WHITELIST_KEY, checkPolicy } from './policy.service';
import type { RateLimitRequest } from '@rateforge/types';

const member = jest.fn<(key: string, ip: string) => Promise<number>>();
const quota = jest.fn();
jest.mock('../redis/client', () => ({ createRedisClient: () => ({ sismember: member }) }));
jest.mock('./rate-limit.service', () => ({ checkLimit: (req: unknown) => quota(req) }));

const request = { identity: { ip: '192.0.2.5' }, timestamp: 123 } as RateLimitRequest;
const connected = () => false;
const decision = { allowed: true, limit: 3, remaining: 2, resetAt: 5000 };

beforeEach(() => {
  member.mockReset();
  quota.mockReset().mockReturnValue(decision);
});

it.each([
  [1, 1, 'BLACKLISTED'],
  [1, 0, 'BLACKLISTED'],
  [1, -1, 'BLACKLISTED'],
  [0, 1, 'WHITELISTED'],
  [-1, 1, 'WHITELISTED'],
  [0, 0, 'quota'],
  [-1, 0, 'quota'],
  [0, -1, 'quota'],
  [-1, -1, 'quota'],
] as const)('black=%s white=%s gives %s (-1 means lookup failure)', async (black, white, expected) => {
  member.mockImplementation(async key => {
    const value = key === BLACKLIST_KEY ? black : white;
    if (value === -1) throw new Error('Redis error');
    return value;
  });
  const result = await checkPolicy(request, connected);
  expect(member.mock.calls).toEqual([[BLACKLIST_KEY, request.identity.ip], [WHITELIST_KEY, request.identity.ip]]);
  if (expected === 'quota') {
    expect(result).toBe(decision);
    expect(quota).toHaveBeenCalledTimes(1);
    expect(quota).toHaveBeenCalledWith(request);
  } else {
    const allowed = expected === 'WHITELISTED';
    const limit = allowed ? Infinity : 0;
    expect(result).toEqual({ allowed, reason: expected, limit, remaining: limit, resetAt: 60123 });
    expect(quota).not.toHaveBeenCalled();
  }
});

it('starts both lookups concurrently and skips debit on disconnect', async () => {
  let release!: (value: number) => void;
  const waiting = new Promise<number>(resolve => { release = resolve; });
  member.mockReturnValue(waiting);
  let closed = false;
  const result = checkPolicy(request, () => closed);
  expect(member).toHaveBeenCalledTimes(2);
  closed = true;
  release(0);
  await expect(result).resolves.toBeUndefined();
  expect(quota).not.toHaveBeenCalled();
});

it('propagates quota failures to the gateway fail-open path', async () => {
  member.mockResolvedValue(0);
  quota.mockImplementation(() => { throw new Error('quota failure'); });
  await expect(checkPolicy(request, connected)).rejects.toThrow('quota failure');
});
