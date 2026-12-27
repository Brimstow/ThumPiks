/**
 * Single source of truth for deep-link URLs pointing into the ThumPiks Studio
 * web frontend (used by CLI / Agent responses).
 */

import { parseCorsOrigins } from '../config/security.config';

const DEFAULT_FRONTEND_URL = 'https://thumpiks.com';

export function resolveFrontendBaseUrl(
  env: NodeJS.ProcessEnv = process.env
): string {
  const candidates = [
    env.FRONTEND_URL,
    env.CLIENT_URL,
    env.APP_URL,
    parseCorsOrigins(env.CORS_ORIGIN)[0],
  ];

  for (const raw of candidates) {
    if (typeof raw === 'string') {
      const trimmed = raw.trim().replace(/\/+$/, '');
      if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
        return trimmed;
      }
    }
  }

  return DEFAULT_FRONTEND_URL;
}

export function buildStudioPath(thumbnailId: string): string {
  return `/studio/${encodeURIComponent(thumbnailId)}`;
}

export function buildStudioUrl(
  thumbnailId: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  return `${resolveFrontendBaseUrl(env)}${buildStudioPath(thumbnailId)}`;
}

export function buildProjectUrl(
  projectId: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  return `${resolveFrontendBaseUrl(env)}/projects/${encodeURIComponent(projectId)}`;
}
