import { Router } from 'express';
import {
  authenticateAnyScopeOrSession,
  authenticateToken,
} from '../../middleware/auth.middleware';
import type { AuthRequest } from '../../types/auth';
import {
  createApiKeyHandler,
  listApiKeysHandler,
  revokeApiKeyHandler,
  revokeCurrentApiKeyHandler,
  whoAmIHandler,
} from './api-keys.controller';

const router = Router();

// Accepts session OR any valid personal API key (never returns raw key)
router.get('/whoami', authenticateAnyScopeOrSession(), (req, res) =>
  whoAmIHandler(req as AuthRequest, res)
);

// Self-revoke for `thumpiks auth logout` (API key bearer only; verified in controller)
router.post('/revoke-current', authenticateAnyScopeOrSession(), (req, res) =>
  revokeCurrentApiKeyHandler(req as AuthRequest, res)
);

// Key management is strictly session-only (API keys cannot mint/list/revoke keys)
router.post('/', authenticateToken, (req, res) =>
  createApiKeyHandler(req as AuthRequest, res)
);
router.get('/', authenticateToken, (req, res) =>
  listApiKeysHandler(req as AuthRequest, res)
);
router.delete('/:id', authenticateToken, (req, res) =>
  revokeApiKeyHandler(req as AuthRequest, res)
);

export default router;
