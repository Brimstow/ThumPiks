/**
 * Admin Auth Service
 *
 * Handles admin authentication using HttpOnly `admin_token` cookies.
 * Never persists JWT tokens in localStorage.
 * - Development: uses mock data (no backend needed)
 * - Production: hits real /api/admin/auth/* endpoints
 */

import { adminApi, setAdminUser, clearAdminAuth } from './adminApiClient';
import { mockAdminLogin, mockAdminMe } from './adminMockData';
import { createAdminService } from './createAdminService';

function extractAdminProfile(
  result: Record<string, unknown>
): Record<string, unknown> | null {
  const topLevelAdmin = result.admin;
  if (topLevelAdmin && typeof topLevelAdmin === 'object') {
    return topLevelAdmin as Record<string, unknown>;
  }
  const data = result.data as Record<string, unknown> | undefined;
  if (data?.user && typeof data.user === 'object') {
    return data.user as Record<string, unknown>;
  }
  if (data?.admin && typeof data.admin === 'object') {
    return data.admin as Record<string, unknown>;
  }
  if (data && typeof data === 'object' && 'id' in data && 'email' in data) {
    return data;
  }
  return null;
}

function handleAdminResponse(result: {
  success: boolean;
  data?: unknown;
  admin?: unknown;
  error?: string;
}) {
  if (result.success) {
    const profile = extractAdminProfile(result as Record<string, unknown>);
    if (profile) {
      setAdminUser(profile);
      return { ...result, data: profile };
    }
  }
  return result;
}

const realImpl = {
  async login(email: string, password: string) {
    const result = await adminApi.post<Record<string, unknown>>(
      '/auth/login',
      { email, password }
    );
    return handleAdminResponse(result);
  },

  async logout() {
    await adminApi.post('/auth/logout');
    clearAdminAuth();
    return { success: true };
  },

  async getCurrentAdmin() {
    const result = await adminApi.get<Record<string, unknown>>('/auth/me');
    return handleAdminResponse(result);
  },
};

const mockImpl = {
  async login(email: string, password: string) {
    const result = await mockAdminLogin(email, password);
    return handleAdminResponse(result);
  },

  async logout() {
    clearAdminAuth();
    return { success: true };
  },

  async getCurrentAdmin() {
    const result = await mockAdminMe();
    return handleAdminResponse(result);
  },
};

export const adminAuthService = createAdminService(realImpl, mockImpl);
