import { jest } from '@jest/globals';
import { checkPolicy, checkLimit, isBlacklisted, isWhitelisted } from './rate-limiter.client';
import type { RateLimitRequest } from '@rateforge/types';

describe('limiter cancellation', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(globalThis, 'fetch').mockImplementation((_url, options) =>
      new Promise<Response>((_, reject) => {
        const signal = options!.signal!;
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      }));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('propagates caller cancellation through policy fallbacks and quota', async () => {
    const caller = new AbortController();
    const pending = [
      isBlacklisted('127.0.0.1', caller.signal),
      isWhitelisted('127.0.0.1', caller.signal),
      checkLimit({} as RateLimitRequest, caller.signal),
      checkPolicy({} as RateLimitRequest, caller.signal),
    ];
    caller.abort();
    for (const result of pending) await expect(result).rejects.toBe(caller.signal.reason);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('retains the three-second timeout and list fallbacks for connected clients', async () => {
    const { signal } = new AbortController();
    const lists = Promise.all([isBlacklisted('127.0.0.1', signal), isWhitelisted('127.0.0.1', signal)]);
    const quota = expect(checkLimit({} as RateLimitRequest, signal)).rejects.toMatchObject({ name: 'AbortError' });
    const policy = expect(checkPolicy({} as RateLimitRequest, signal)).rejects.toMatchObject({ name: 'AbortError' });
    jest.advanceTimersByTime(3000);
    await expect(lists).resolves.toEqual([false, false]);
    await quota;
    await policy;
    expect(signal.aborted).toBe(false);
  });
});

it('uses one signed policy POST and decodes whitelist nulls only for policy checks', async () => {
  const wire = { allowed: true, reason: 'WHITELISTED', remaining: null, limit: null, resetAt: 5000 };
  const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json(wire));
  try {
    const req = {} as RateLimitRequest;
    const result = await checkPolicy(req, new AbortController().signal);
    expect(result).toEqual({ ...wire, remaining: Infinity, limit: Infinity });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledWith(expect.stringMatching(/\/api\/v1\/policy\/check$/),
      expect.objectContaining({ method: 'POST', headers: expect.objectContaining({
        'x-rateforge-signature': expect.any(String),
      }) }));
    await expect(checkLimit(req)).rejects.toThrow('Invalid quota fields');
  } finally {
    fetchSpy.mockRestore();
  }
});
