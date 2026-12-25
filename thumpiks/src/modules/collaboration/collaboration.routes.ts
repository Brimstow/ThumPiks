import express, { RequestHandler } from 'express';
import {
  createTeam,
  getUserTeams,
  getTeamById,
  updateTeam,
  deleteTeam,
  inviteUserToTeam,
  getUserInvitations,
  respondToInvitation,
  removeTeamMember,
  updateMemberRole,
  getTeamProjects,
} from './collaboration.controller';
import { authenticateToken } from '../../middleware/auth.middleware';

const router = express.Router();

// Team routes
router.post('/teams', authenticateToken, createTeam);
router.get(
  '/teams',
  authenticateToken,
  getUserTeams as unknown as RequestHandler
);
router.get('/teams/:id', authenticateToken, getTeamById);
router.put('/teams/:id', authenticateToken, updateTeam);
router.delete('/teams/:id', authenticateToken, deleteTeam);

// Team member routes
router.post('/teams/:teamId/invite', authenticateToken, inviteUserToTeam);
router.delete(
  '/teams/:teamId/members/:memberId',
  authenticateToken,
  removeTeamMember as unknown as RequestHandler
);
router.put(
  '/teams/:teamId/members/:memberId/role',
  authenticateToken,
  updateMemberRole as unknown as RequestHandler
);

// Invitation routes
router.get(
  '/invitations',
  authenticateToken,
  getUserInvitations as unknown as RequestHandler
);
router.post(
  '/invitations/:id/respond',
  authenticateToken,
  respondToInvitation as unknown as RequestHandler
);

// Team projects routes
router.get('/teams/:teamId/projects', authenticateToken, getTeamProjects);

export default router;
