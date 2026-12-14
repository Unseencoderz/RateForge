import { AlgorithmType } from '@rateforge/types';

import { checkLimit, isBlacklisted, isWhitelisted } from '../services/rate-limiter.client';
import { getErrorMeta, getRequestLogger } from '../utils/logger';

import type { RateLimitRequest, RateLimitResult } from '@rateforge/types';
import type { Request, Response, NextFunction } from 'express';

/**
 * Extend Express Request so that downstream middleware and route handlers
 * can read the rate-limit result without re-running the check.
 */
declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /**
       * Populated by `applyRateLimit` after a successful rate-limit check.
       * Will be `undefined` if the middleware has not yet run.
       */
      rateLimitResult?: RateLimitResult;
    }
  }
}

/**
 * ⚠️  Response handling (setting headers, sending 429) is implemented in the
 *     separate `rate-limit-response` middleware. Keeping the check
 *     and response separate makes each piece independently testable.
 *
 * If auth middleware has already run, authenticated identities are used for
 * per-user limits. Otherwise the middleware falls back to anonymous IP-based
 * limiting so public routes still work safely.
 */
export async function applyRateLimit(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const endpoint = `${req.baseUrl}${req.path}` || req.originalUrl;

  // Guard: if auth middleware did not run (misconfigured pipeline), treat
  // the client as anonymous rather than crashing.
  const identity = req.clientIdentity ?? {
    userId: 'anonymous',
    ip: req.ip ?? req.socket?.remoteAddress ?? '0.0.0.0',
    tier: 'free',
  };

  const rlRequest: RateLimitRequest = {
    // Composite client identifier: userId takes precedence over raw IP so that
    // authenticated users share a per-account limit across multiple IPs.
    clientId: identity.userId !== 'anonymous' ? identity.userId : identity.ip,
    identity,
    endpoint,
    method: req.method,
    timestamp: Date.now(),
    // The factory selects the concrete algorithm based on the matched rule;
    // passing TOKEN_BUCKET here is an advisory hint only.
    algorithm: AlgorithmType.TOKEN_BUCKET,
  };

  if (res.destroyed || req.aborted) return;

  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableFinished) controller.abort();
  };
  res.once('close', onClose);

  try {
    const clientIp = identity.ip;
    const [blacklisted, whitelisted] = await Promise.all([
      isBlacklisted(clientIp, controller.signal),
      isWhitelisted(clientIp, controller.signal),
    ]);

    if (controller.signal.aborted || res.destroyed) return;
    if (blacklisted) {
      req.rateLimitResult = {
        allowed: false,
        limit: 0,
        remaining: 0,
        resetAt: rlRequest.timestamp + 60_000,
        reason: 'BLACKLISTED',
      };
      next();
      return;
    }

    if (whitelisted) {
      req.rateLimitResult = {
        allowed: true,
        limit: Infinity,
        remaining: Infinity,
        resetAt: rlRequest.timestamp + 60_000,
        reason: 'WHITELISTED',
      };
      next();
      return;
    }

    const result = await checkLimit(rlRequest, controller.signal);
    if (controller.signal.aborted || res.destroyed) return;
    req.rateLimitResult = result;
  } catch (err) {
    if (controller.signal.aborted || res.destroyed) return;

    // Fail-open: if RateLimitService throws (e.g. Redis unreachable), allow
    // the request rather than blocking all traffic.
    req.rateLimitResult = {
      allowed: true,
      limit: Infinity,
      remaining: Infinity,
      resetAt: rlRequest.timestamp + 60_000,
      reason: 'RATE_LIMIT_SERVICE_ERROR',
    };

    getRequestLogger(req).error({
      message: 'Rate limiter request failed and gateway failed open',
      event: 'rate_limit.fail_open',
      path: endpoint,
      method: req.method,
      clientId: rlRequest.clientId,
      ...getErrorMeta(err),
    });
  } finally {
    res.off('close', onClose);
  }

  next();
}
