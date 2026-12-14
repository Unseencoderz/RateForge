import { HTTP_STATUS_TOO_MANY_REQUESTS } from '@rateforge/types';

import { getRequestLogger } from '../utils/logger';

import type { Request, Response, NextFunction } from 'express';

/**
 * Run after applyRateLimit. Set finite quota headers only, and express reset
 * time in epoch seconds. A blacklist match returns 403. A quota denial returns
 * 429 with Retry-After in seconds. Allowed requests continue. If the decision
 * is missing, warn and continue without policy headers.
 */
export function sendRateLimitResponse(req: Request, res: Response, next: NextFunction): void {
  const result = req.rateLimitResult;

  // Guard: if applyRateLimit did not run (pipeline misconfiguration) allow
  // the request through rather than crashing.  Log a warning so the
  // misconfiguration is visible in observability tooling.
  if (!result) {
    getRequestLogger(req).warn({
      message: 'Rate limit response middleware ran without a result',
      event: 'rate_limit.result_missing',
      path: req.originalUrl,
      method: req.method,
    });
    next();
    return;
  }

  // Unmatched rules, whitelist exemptions and fail-open decisions use Infinity.
  // We omit those headers to avoid sending "Infinity" as a header value,
  // which would confuse HTTP clients.
  if (Number.isFinite(result.limit)) {
    res.setHeader('X-RateLimit-Limit', result.limit);
  }

  if (Number.isFinite(result.remaining)) {
    res.setHeader('X-RateLimit-Remaining', result.remaining);
  }

  // Convert epoch ms → epoch seconds (RFC-compatible, GitHub convention)
  const resetSeconds = Math.ceil(result.resetAt / 1_000);
  res.setHeader('X-RateLimit-Reset', resetSeconds);

  if (result.ruleId) {
    res.setHeader('X-RateLimit-Rule', result.ruleId);
  }

  if (result.allowed) {
    next();
    return;
  }

  // Blacklisted requests should be forbidden (403), not rate-limited (429).
  if (result.reason === 'BLACKLISTED') {
    res.status(403).json({
      success: false,
      error: {
        code: 'FORBIDDEN',
        message: 'Your IP address has been blocked.',
      },
    });
    return;
  }

  // RFC 7231 §7.1.3: Retry-After value is a delay in seconds (integer).
  const retryAfterSeconds =
    result.retryAfterMs !== undefined
      ? Math.ceil(result.retryAfterMs / 1_000)
      : Math.max(0, resetSeconds - Math.ceil(Date.now() / 1_000));

  res.setHeader('Retry-After', retryAfterSeconds);

  res.status(HTTP_STATUS_TOO_MANY_REQUESTS).json({
    success: false,
    error: {
      code: 'RATE_LIMIT_EXCEEDED',
      message: 'Too many requests. Please slow down.',
      retryAfterMs: result.retryAfterMs ?? retryAfterSeconds * 1_000,
      details: {
        limit: result.limit,
        remaining: result.remaining,
        resetAt: result.resetAt,
        ruleId: result.ruleId ?? null,
        reason: result.reason ?? 'RATE_LIMIT_EXCEEDED',
      },
    },
  });
}
