import {
  HTTP_STATUS_OK,
  HTTP_STATUS_CREATED,
  HTTP_STATUS_BAD_REQUEST,
  HTTP_STATUS_INTERNAL_SERVER_ERROR,
} from '@rateforge/types';
import express, { Router } from 'express';
import { z } from 'zod';

import { persistRulesToStore } from '../config/rules-store';
import { requireAdmin, verifyToken } from '../middleware/auth';
import { applyRateLimit } from '../middleware/rate-limit';
import { sendRateLimitResponse } from '../middleware/rate-limit-response';
import {
  addToBlacklist,
  addToWhitelist,
  getRules,
  resetLimit,
} from '../services/rate-limiter.client';
import { getErrorMeta, getRequestLogger } from '../utils/logger';

import type {
  ApiResponse,
  RuleConfig,
  AdminRulePayload,
  ResetClientResponse,
} from '@rateforge/types';
import type { Request, Response } from 'express';

//
// Mirrors the Zod schema in rules-loader.ts so that the same constraints
// that govern the file format also govern the HTTP request body.
// Using AlgorithmType enum values directly keeps this schema in sync with
// the shared types package.

const AlgorithmTypeValues = [
  'fixed_window',
  'sliding_window',
  'token_bucket',
  'leaky_bucket',
] as const;

const RuleConfigBodySchema = z
  .object({
    id: z.string().min(1),
    description: z.string().optional(),
    clientTier: z.string().optional(),
    endpointPattern: z.string().min(1),
    method: z.string().toUpperCase().optional(),
    windowMs: z.number().int().positive(),
    maxRequests: z.number().int().positive(),
    burstCapacity: z.number().int().nonnegative().optional(),
    algorithm: z.enum(AlgorithmTypeValues).default('token_bucket'),
    enabled: z.boolean(),
  })
  .strict();

const AdminRulePayloadSchema = z.object({
  rules: z.array(RuleConfigBodySchema).min(1, 'At least one rule is required'),
});

function findDuplicateIds(rules: RuleConfig[]): string[] {
  const ids = rules.map((r) => r.id);
  return [...new Set(ids.filter((id, i) => ids.indexOf(id) !== i))];
}

/**
 * GET /api/v1/admin/rules
 */
export async function getAdminRules(_req: Request, res: Response): Promise<void> {
  try {
    const rules = (await getRules()) as RuleConfig[];

    const body: ApiResponse<RuleConfig[]> = {
      success: true,
      data: rules,
    };

    res.status(HTTP_STATUS_OK).json(body);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';

    const body: ApiResponse<never> = {
      success: false,
      error: {
        code: 'INTERNAL_ERROR',
        message: `Failed to retrieve rules: ${message}`,
      },
    };

    res.status(HTTP_STATUS_INTERNAL_SERVER_ERROR).json(body);
  }
}

/**
 * Replace the active Redis snapshot. Disk rules only seed an empty store.
 * Error contract:
 *   400  — body fails Zod validation, or duplicate ids detected
 *   500  — unexpected Redis error
 */
export async function postAdminRules(req: Request, res: Response): Promise<void> {
  const parseResult = AdminRulePayloadSchema.safeParse(req.body);

  if (!parseResult.success) {
    const issues = parseResult.error.issues.map((i) => ({
      path: i.path.join('.'),
      message: i.message,
    }));

    const body: ApiResponse<never> = {
      success: false,
      error: {
        code: 'INVALID_RULE_CONFIG',
        message: 'Request body failed schema validation.',
        details: issues,
      },
    };
    res.status(HTTP_STATUS_BAD_REQUEST).json(body);
    return;
  }

  const payload = parseResult.data as AdminRulePayload;

  const dupes = findDuplicateIds(payload.rules);

  if (dupes.length > 0) {
    const body: ApiResponse<never> = {
      success: false,
      error: {
        code: 'INVALID_RULE_CONFIG',
        message: `Duplicate rule ids: ${dupes.join(', ')}. Each rule must have a unique id.`,
      },
    };
    res.status(HTTP_STATUS_BAD_REQUEST).json(body);
    return;
  }

  try {
    await persistRulesToStore(payload.rules);

    const body: ApiResponse<RuleConfig[]> = {
      success: true,
      data: payload.rules,
    };
    res.status(HTTP_STATUS_CREATED).json(body);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);

    getRequestLogger(req).error({
      message: 'Admin rules persistence failed',
      event: 'admin.rules.persist_failed',
      ...getErrorMeta(err),
    });

    const body: ApiResponse<never> = {
      success: false,
      error: {
        code: 'INTERNAL_ERROR',
        message: `Failed to persist rules: ${message}`,
      },
    };
    res.status(HTTP_STATUS_INTERNAL_SERVER_ERROR).json(body);
  }
}

/**
 * POST /api/v1/admin/reset/:clientId
 *
 * Deletes all Redis rate-limit keys for the specified client and evicts the
 * in-memory algorithm cache so the client starts fresh on the next request.
 *
 * `:clientId` is the same string used as the `clientId` field in
 * `RateLimitRequest` — typically a `userId` for authenticated clients or an
 * IP address for anonymous clients.
 *
 * Response 200: { deletedKeys: number }
 * Response 400: clientId param missing or empty
 * Response 500: Redis error
 */
export async function postAdminResetClient(req: Request, res: Response): Promise<void> {
  const { clientId } = req.params;

  if (!clientId || clientId.trim() === '') {
    const body: ApiResponse<never> = {
      success: false,
      error: { code: 'BAD_REQUEST', message: 'clientId param must be a non-empty string.' },
    };
    res.status(HTTP_STATUS_BAD_REQUEST).json(body);
    return;
  }

  try {
    const deletedKeys = await resetLimit(clientId);

    const body: ApiResponse<ResetClientResponse> = {
      success: true,
      data: { clientId, deletedKeys },
    };
    res.status(HTTP_STATUS_OK).json(body);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    getRequestLogger(req).error({
      message: 'Admin reset client failed',
      event: 'admin.client_reset.failed',
      clientId,
      ...getErrorMeta(err),
    });

    const body: ApiResponse<never> = {
      success: false,
      error: { code: 'INTERNAL_ERROR', message: `Failed to reset client: ${message}` },
    };
    res.status(HTTP_STATUS_INTERNAL_SERVER_ERROR).json(body);
  }
}

/**
 * POST /api/v1/admin/blacklist
 *
 * Adds an IP address to the shared blacklist (rate-limiter service).
 */
export async function postAdminBlacklist(req: Request, res: Response): Promise<void> {
  const ip = (req.body as { ip?: unknown })?.ip;

  if (typeof ip !== 'string' || ip.trim() === '') {
    const body: ApiResponse<never> = {
      success: false,
      error: { code: 'BAD_REQUEST', message: 'ip required' },
    };
    res.status(HTTP_STATUS_BAD_REQUEST).json(body);
    return;
  }

  try {
    await addToBlacklist(ip);
    res.status(HTTP_STATUS_OK).json({ success: true, data: { ip, list: 'blacklist' } });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    res.status(HTTP_STATUS_INTERNAL_SERVER_ERROR).json({
      success: false,
      error: { code: 'INTERNAL_ERROR', message },
    });
  }
}

/**
 * POST /api/v1/admin/whitelist
 *
 * Adds an IP address to the shared whitelist (rate-limiter service).
 */
export async function postAdminWhitelist(req: Request, res: Response): Promise<void> {
  const ip = (req.body as { ip?: unknown })?.ip;

  if (typeof ip !== 'string' || ip.trim() === '') {
    const body: ApiResponse<never> = {
      success: false,
      error: { code: 'BAD_REQUEST', message: 'ip required' },
    };
    res.status(HTTP_STATUS_BAD_REQUEST).json(body);
    return;
  }

  try {
    await addToWhitelist(ip);
    res.status(HTTP_STATUS_OK).json({ success: true, data: { ip, list: 'whitelist' } });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    res.status(HTTP_STATUS_INTERNAL_SERVER_ERROR).json({
      success: false,
      error: { code: 'INTERNAL_ERROR', message },
    });
  }
}

export const adminRouter: Router = Router();

adminRouter.use(express.json());

adminRouter.use(verifyToken);
adminRouter.use(requireAdmin);
adminRouter.use(applyRateLimit);
adminRouter.use(sendRateLimitResponse);
adminRouter.get('/rules', (req, res, next) => {
  getAdminRules(req, res).catch(next);
});
adminRouter.post('/rules', postAdminRules);
adminRouter.post('/reset/:clientId', postAdminResetClient);

adminRouter.post('/blacklist', (req, res, next) => {
  postAdminBlacklist(req, res).catch(next);
});
adminRouter.post('/whitelist', (req, res, next) => {
  postAdminWhitelist(req, res).catch(next);
});
