import { Router } from 'express';
import { authenticateWithScope } from '../../middleware/auth.middleware';
import { userAiChatRateLimit } from '../../middleware/security.middleware';
import { AuthRequest } from '../../types/auth';
import { parseEditorCommand } from './editor-command.controller';

const router = Router();

// All editor command routes require authentication (or editor:write API key scope)
router.use(authenticateWithScope('editor:write'));

// POST /api/editor-command - Parse natural language into editor actions
router.post('/', userAiChatRateLimit, (req, res) =>
  parseEditorCommand(req as AuthRequest, res)
);

export default router;
