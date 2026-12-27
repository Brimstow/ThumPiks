import type { Request, Response } from 'express';
import type { AuthRequest } from '../../types/auth';
import { requireUser } from '../../middleware/auth.middleware';
import { logger } from '../../utils/logger';
import { getCliAuthService } from './cli-auth.service';

function setDeviceSecurityHeaders(res: Response): void {
  res.set('Cache-Control', 'private, no-store');
  res.set('Referrer-Policy', 'no-referrer');
  res.set('Vary', 'Authorization, Cookie');
}

export async function startDeviceAuthHandler(
  req: Request,
  res: Response
): Promise<Response | void> {
  setDeviceSecurityHeaders(res);
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const payload = await getCliAuthService().startDeviceAuth({
      os: body.os,
      hostname: body.hostname,
      cliVersion: body.cliVersion,
    });
    return res.status(200).json(payload);
  } catch (err: unknown) {
    logger.error(
      'Failed to start CLI device authorization',
      err instanceof Error ? err : new Error(String(err))
    );
    return res
      .status(500)
      .json({ error: 'Failed to start device authorization' });
  }
}

export async function pollDeviceTokenHandler(
  req: Request,
  res: Response
): Promise<Response | void> {
  setDeviceSecurityHeaders(res);
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const deviceCode = body.device_code ?? body.deviceCode;
    const outcome = await getCliAuthService().pollDeviceToken(deviceCode);
    return res.status(outcome.statusCode).json(outcome.body);
  } catch (err: unknown) {
    logger.error(
      'Failed to exchange CLI device code',
      err instanceof Error ? err : new Error(String(err))
    );
    return res
      .status(500)
      .json({
        error: 'server_error',
        error_description: 'Token exchange failed',
      });
  }
}

export async function verifyDeviceCodeHandler(
  req: AuthRequest,
  res: Response
): Promise<Response | void> {
  setDeviceSecurityHeaders(res);
  const user = requireUser(req, res);
  if (!user) return;

  try {
    const rawCode = req.query.user_code ?? req.query.userCode;
    const result = await getCliAuthService().inspectPendingUserCode(
      user.id,
      rawCode
    );
    if (result.status === 'invalid_code') {
      return res.status(400).json({
        error: 'Enter the 8-character code shown in your terminal',
        code: 'INVALID_USER_CODE',
      });
    }
    if (result.status === 'invalid_or_expired') {
      return res.status(404).json({
        error: 'This authorization code is invalid or has expired',
        code: 'DEVICE_CODE_EXPIRED',
      });
    }
    return res.status(200).json(result);
  } catch (err: unknown) {
    logger.error(
      'Failed to verify CLI device code',
      err instanceof Error ? err : new Error(String(err)),
      { userId: user.id }
    );
    return res.status(500).json({ error: 'Failed to verify code' });
  }
}

export async function approveDeviceCodeHandler(
  req: AuthRequest,
  res: Response
): Promise<Response | void> {
  setDeviceSecurityHeaders(res);
  const user = requireUser(req, res);
  if (!user) return;

  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const rawCode = body.user_code ?? body.userCode;
    const result = await getCliAuthService().approveUserCode(user.id, rawCode);

    if (result.status === 'invalid_code') {
      return res.status(400).json({
        error: 'Enter the 8-character code shown in your terminal',
        code: 'INVALID_USER_CODE',
      });
    }
    if (result.status === 'key_limit_reached') {
      return res.status(409).json({
        error: `Maximum of ${result.maxActiveKeys} active CLI/API keys reached. Revoke an unused key in Account Security first.`,
        code: 'API_KEY_LIMIT_REACHED',
      });
    }
    if (result.status === 'invalid_or_expired') {
      return res.status(404).json({
        error: 'This authorization code is invalid or has expired',
        code: 'DEVICE_CODE_EXPIRED',
      });
    }

    return res.status(200).json(result);
  } catch (err: unknown) {
    logger.error(
      'Failed to approve CLI device code',
      err instanceof Error ? err : new Error(String(err)),
      { userId: user.id }
    );
    return res.status(500).json({ error: 'Failed to approve device' });
  }
}

export async function denyDeviceCodeHandler(
  req: AuthRequest,
  res: Response
): Promise<Response | void> {
  setDeviceSecurityHeaders(res);
  const user = requireUser(req, res);
  if (!user) return;

  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const rawCode = body.user_code ?? body.userCode;
    const result = await getCliAuthService().denyUserCode(user.id, rawCode);

    if (result.status === 'invalid_code') {
      return res.status(400).json({
        error: 'Enter the 8-character code shown in your terminal',
        code: 'INVALID_USER_CODE',
      });
    }
    if (result.status === 'invalid_or_expired') {
      return res.status(404).json({
        error: 'This authorization code is invalid or has expired',
        code: 'DEVICE_CODE_EXPIRED',
      });
    }

    return res.status(200).json(result);
  } catch (err: unknown) {
    logger.error(
      'Failed to deny CLI device code',
      err instanceof Error ? err : new Error(String(err)),
      { userId: user.id }
    );
    return res.status(500).json({ error: 'Failed to deny device' });
  }
}
