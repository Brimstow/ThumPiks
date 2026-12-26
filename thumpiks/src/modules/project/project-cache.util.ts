import crypto from 'crypto';
import type { CacheService } from '../../services/cache.service';

const PROJECT_VERSION_TTL_SECONDS = 86400;

export function getProjectVersionKey(userId: string): string {
  return `cache:v:projects:u:${userId}`;
}

function newVersionToken(): string {
  return `${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`;
}

export async function getUserProjectCacheVersion(
  cache: CacheService,
  userId: string
): Promise<string> {
  const key = getProjectVersionKey(userId);
  const existing = await cache.get<string>(key);
  if (typeof existing === 'string' && existing.length > 0) {
    return existing;
  }

  const candidate = newVersionToken();
  const won =
    typeof cache.setIfNotExists === 'function'
      ? await cache.setIfNotExists(key, candidate, PROJECT_VERSION_TTL_SECONDS)
      : (await cache.set(key, candidate, PROJECT_VERSION_TTL_SECONDS), true);
  if (!won) {
    const winner = await cache.get<string>(key);
    if (typeof winner === 'string' && winner.length > 0) {
      return winner;
    }
  }
  return candidate;
}

export async function bumpUserProjectCacheVersion(
  cache: CacheService,
  userId: string
): Promise<string> {
  const key = getProjectVersionKey(userId);
  const token = newVersionToken();
  if (typeof cache.setVersionToken === 'function') {
    await cache.setVersionToken(key, token, PROJECT_VERSION_TTL_SECONDS);
  } else {
    await cache.set(key, token, PROJECT_VERSION_TTL_SECONDS);
  }
  return token;
}
