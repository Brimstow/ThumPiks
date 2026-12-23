/**
 * Tests for adminAuthService — HttpOnly Cookie Admin Authentication Service
 */

const mockLocalStorage: Record<string, string> = {};
const localStorageMock = {
  getItem: jest.fn((key: string) => mockLocalStorage[key] ?? null),
  setItem: jest.fn((key: string, value: string) => {
    mockLocalStorage[key] = value;
  }),
  removeItem: jest.fn((key: string) => {
    delete mockLocalStorage[key];
  }),
  clear: jest.fn(() => {
    Object.keys(mockLocalStorage).forEach(k => delete mockLocalStorage[k]);
  }),
  get length() {
    return Object.keys(mockLocalStorage).length;
  },
  key: jest.fn((i: number) => Object.keys(mockLocalStorage)[i] ?? null),
};
Object.defineProperty(window, 'localStorage', { value: localStorageMock });

jest.mock('../../../config/environment', () => ({
  API_BASE_URL: 'http://localhost:8550',
  IS_DEVELOPMENT: true,
}));

let mockShouldUseMock = true;
jest.mock('../adminApiClient', () => {
  const actual: Record<string, unknown> = {};
  actual.shouldUseMockData = jest.fn(() => mockShouldUseMock);
  actual.getAdminUser = jest.fn(() => {
    const raw = mockLocalStorage['adminUser'];
    return raw ? JSON.parse(raw) : null;
  });
  actual.setAdminUser = jest.fn((user: Record<string, unknown>) => {
    mockLocalStorage['adminUser'] = JSON.stringify(user);
  });
  actual.clearAdminAuth = jest.fn(() => {
    delete mockLocalStorage['adminToken'];
    delete mockLocalStorage['adminUser'];
  });
  actual.isAdminAuthenticated = jest.fn(() => !!mockLocalStorage['adminUser']);
  actual.adminApi = {
    get: jest.fn().mockResolvedValue({ success: true, data: {} }),
    post: jest.fn().mockResolvedValue({ success: true, data: {} }),
    put: jest.fn().mockResolvedValue({ success: true, data: {} }),
    delete: jest.fn().mockResolvedValue({ success: true, data: {} }),
  };
  actual.adminFetch = jest.fn().mockResolvedValue({ success: true, data: {} });
  return actual;
});

jest.mock('../adminMockData', () => ({
  mockAdminLogin: jest.fn().mockResolvedValue({
    success: true,
    data: {
      token: 'mock-jwt-token',
      user: {
        id: 'mock-1',
        email: 'admin@mock.com',
        name: 'Mock Admin',
        roles: ['admin'],
        permissions: ['users.view'],
      },
    },
  }),
  mockAdminMe: jest.fn().mockResolvedValue({
    success: true,
    data: { id: 'mock-1', email: 'admin@mock.com', name: 'Mock Admin' },
  }),
}));

import { adminAuthService } from '../adminAuthService';
import { setAdminUser, clearAdminAuth, adminApi } from '../adminApiClient';
import { mockAdminLogin, mockAdminMe } from '../adminMockData';

describe('adminAuthService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    Object.keys(mockLocalStorage).forEach(k => delete mockLocalStorage[k]);
    mockShouldUseMock = true;
  });

  describe('login (mock mode)', () => {
    it('stores only non-sensitive admin profile (never adminToken) on success', async () => {
      const result = await adminAuthService.login(
        'admin@test.com',
        'password123'
      );

      expect(mockAdminLogin).toHaveBeenCalledWith(
        'admin@test.com',
        'password123'
      );
      expect(result.success).toBe(true);
      expect(setAdminUser).toHaveBeenCalledWith(
        expect.objectContaining({ email: 'admin@mock.com' })
      );
      expect(mockLocalStorage['adminToken']).toBeUndefined();
    });

    it('does not store user on failed login', async () => {
      (mockAdminLogin as jest.Mock).mockResolvedValueOnce({
        success: false,
        error: 'Invalid credentials',
      });

      const result = await adminAuthService.login('bad@test.com', 'wrong');

      expect(result.success).toBe(false);
      expect(setAdminUser).not.toHaveBeenCalled();
    });
  });

  describe('login (real mode)', () => {
    it('normalizes cookie-based { success, admin } response without storing a token', async () => {
      mockShouldUseMock = false;
      (adminApi.post as jest.Mock).mockResolvedValueOnce({
        success: true,
        admin: { id: 'real-1', email: 'admin@real.com', name: 'Real Admin' },
      });

      const result = await adminAuthService.login('admin@real.com', 'realpass');

      expect(adminApi.post).toHaveBeenCalledWith('/auth/login', {
        email: 'admin@real.com',
        password: 'realpass',
      });
      expect(result.success).toBe(true);
      expect(result.data).toEqual(
        expect.objectContaining({ email: 'admin@real.com' })
      );
      expect(setAdminUser).toHaveBeenCalledWith(
        expect.objectContaining({ email: 'admin@real.com' })
      );
      expect(mockLocalStorage['adminToken']).toBeUndefined();
    });
  });

  describe('logout', () => {
    it('clears auth in mock mode', async () => {
      mockShouldUseMock = true;
      const result = await adminAuthService.logout();

      expect(result.success).toBe(true);
      expect(clearAdminAuth).toHaveBeenCalled();
    });

    it('calls API and clears auth in real mode', async () => {
      mockShouldUseMock = false;
      (adminApi.post as jest.Mock).mockResolvedValueOnce({ success: true });

      const result = await adminAuthService.logout();

      expect(adminApi.post).toHaveBeenCalledWith('/auth/logout');
      expect(clearAdminAuth).toHaveBeenCalled();
    });
  });

  describe('getCurrentAdmin', () => {
    it('calls mockAdminMe in mock mode', async () => {
      mockShouldUseMock = true;
      const result = await adminAuthService.getCurrentAdmin();

      expect(mockAdminMe).toHaveBeenCalled();
      expect(result.success).toBe(true);
    });

    it('normalizes { success, admin } response from /auth/me in real mode', async () => {
      mockShouldUseMock = false;
      (adminApi.get as jest.Mock).mockResolvedValueOnce({
        success: true,
        admin: { id: 'real-1', email: 'admin@real.com' },
      });

      const result = await adminAuthService.getCurrentAdmin();

      expect(adminApi.get).toHaveBeenCalledWith('/auth/me');
      expect(result.success).toBe(true);
      expect(result.data).toEqual({ id: 'real-1', email: 'admin@real.com' });
    });
  });
});
