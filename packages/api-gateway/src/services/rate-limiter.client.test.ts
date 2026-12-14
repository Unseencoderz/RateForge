import { jest } from '@jest/globals';
import { checkLimit, isBlacklisted, isWhitelisted } from './rate-limiter.client';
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
    ];
    caller.abort();
    for (const result of pending) await expect(result).rejects.toBe(caller.signal.reason);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('retains the three-second timeout and list fallbacks for connected clients', async () => {
    const { signal } = new AbortController();
    const lists = Promise.all([isBlacklisted('127.0.0.1', signal), isWhitelisted('127.0.0.1', signal)]);
    const quota = expect(checkLimit({} as RateLimitRequest, signal)).rejects.toMatchObject({ name: 'AbortError' });
    jest.advanceTimersByTime(3000);
    await expect(lists).resolves.toEqual([false, false]);
    await quota;
    expect(signal.aborted).toBe(false);
  });
});
