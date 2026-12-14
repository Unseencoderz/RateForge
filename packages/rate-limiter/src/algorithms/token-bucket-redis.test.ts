import { createRedisClient } from '../redis/client';

import { TokenBucketRedis } from './token-bucket-redis';

it('starts at base capacity and refills toward the burst ceiling', async () => {
  const bucket = new TokenBucketRedis(createRedisClient(), 10, 60000, 20);
  const key = 'test:redis-burst';
  const clock = jest.spyOn(Date, 'now').mockReturnValue(100000);
  try {
    expect(await bucket.check(key, 10)).toMatchObject({ allowed: true, remaining: 0 });
    expect((await bucket.check(key)).allowed).toBe(false);
    clock.mockReturnValue(154000);
    expect((await bucket.check(key)).remaining).toBe(8);
    clock.mockReturnValue(208000);
    expect((await bucket.check(key)).remaining).toBe(16);
    clock.mockReturnValue(262000);
    expect(await bucket.check(key)).toMatchObject({ allowed: true, remaining: 19 });
    const zero = new TokenBucketRedis(createRedisClient(), 10, 60000, 0);
    expect((await zero.check('test:redis-zero')).allowed).toBe(false);
  } finally {
    clock.mockRestore();
  }
});
