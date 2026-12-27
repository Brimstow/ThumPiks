import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import '@testing-library/jest-dom';

const mockAuthFetch = jest.fn();
jest.mock('../../../utils/api', () => ({
  __esModule: true,
  authFetch: (...args: unknown[]) => mockAuthFetch(...args),
}));

jest.mock('../../../contexts/AuthContext', () => ({
  __esModule: true,
  useAuth: () => ({
    user: { id: 'u1', email: 'creator@example.com' },
    isAuthenticated: true,
    loading: false,
  }),
}));

jest.mock('lucide-react', () => {
  const ReactActual = require('react');
  return new Proxy(
    { __esModule: true },
    {
      get: (target: Record<string, unknown>, prop: string) => {
        if (prop in target) return target[prop];
        return (props: Record<string, unknown>) =>
          ReactActual.createElement('span', props, String(prop));
      },
    }
  );
});

import { CliAuthorizePage } from '../components/CliAuthorizePage';

function renderAt(initialUrl: string) {
  return render(
    <MemoryRouter initialEntries={[initialUrl]}>
      <Routes>
        <Route path="/cli/authorize" element={<CliAuthorizePage />} />
      </Routes>
    </MemoryRouter>
  );
}

describe('CliAuthorizePage', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('renders manual 8-char code entry when no ?user_code query param is present', () => {
    renderAt('/cli/authorize');
    expect(screen.getByLabelText(/Verification Code/i)).toBeInTheDocument();
    expect(mockAuthFetch).not.toHaveBeenCalled();
  });

  it('verifies ?user_code on mount WITHOUT auto-approving, and approves on explicit click', async () => {
    mockAuthFetch
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          status: 'pending',
          userCode: 'BCDF-GHJK',
          deviceName: 'ThumPiks CLI — Windows',
          deviceInfo: { os: 'Windows', hostname: 'WELA-PC', cliVersion: '1.0.0' },
          scopes: ['thumbnails:generate', 'thumbnails:read'],
          expiresAt: '2026-12-27T03:00:00.000Z',
          activeKeyCount: 1,
          maxActiveKeys: 10,
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          status: 'approved',
          deviceName: 'ThumPiks CLI — Windows',
          scopes: ['thumbnails:generate', 'thumbnails:read'],
        }),
      });

    renderAt('/cli/authorize?user_code=BCDF-GHJK');

    expect(await screen.findByTestId('device-user-code')).toHaveTextContent(
      'BCDF-GHJK'
    );
    // MUST only call GET verify on mount — NEVER auto-approve
    expect(mockAuthFetch).toHaveBeenCalledTimes(1);
    expect(mockAuthFetch).toHaveBeenCalledWith(
      '/api/auth/device/verify?user_code=BCDF-GHJK',
      expect.objectContaining({ method: 'GET' })
    );

    fireEvent.click(
      screen.getByRole('button', { name: /Approve CLI Access/i })
    );

    expect(await screen.findByText('Device Connected')).toBeInTheDocument();
    expect(mockAuthFetch).toHaveBeenLastCalledWith(
      '/api/auth/device/approve',
      expect.objectContaining({ method: 'POST' })
    );
  });

  it('denies request on explicit Deny click', async () => {
    mockAuthFetch
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          status: 'pending',
          userCode: 'BCDF-GHJK',
          deviceName: 'ThumPiks CLI',
          deviceInfo: null,
          scopes: ['thumbnails:read'],
          expiresAt: '2026-12-27T03:00:00.000Z',
          activeKeyCount: 0,
          maxActiveKeys: 10,
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ status: 'denied' }),
      });

    renderAt('/cli/authorize?user_code=BCDF-GHJK');
    await screen.findByTestId('device-user-code');

    fireEvent.click(screen.getByRole('button', { name: 'Deny' }));
    expect(await screen.findByText('Access Denied')).toBeInTheDocument();
    await waitFor(() => {
      expect(mockAuthFetch).toHaveBeenLastCalledWith(
        '/api/auth/device/deny',
        expect.objectContaining({ method: 'POST' })
      );
    });
  });

  it('disables Approve and warns when user is already at the 10-key limit', async () => {
    mockAuthFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        status: 'pending',
        userCode: 'BCDF-GHJK',
        deviceName: 'ThumPiks CLI',
        deviceInfo: null,
        scopes: ['thumbnails:read'],
        expiresAt: '2026-12-27T03:00:00.000Z',
        activeKeyCount: 10,
        maxActiveKeys: 10,
      }),
    });

    renderAt('/cli/authorize?user_code=BCDF-GHJK');
    await screen.findByTestId('device-user-code');

    expect(
      screen.getByRole('button', { name: /Approve CLI Access/i })
    ).toBeDisabled();
    expect(screen.getByRole('alert')).toHaveTextContent(/10 \/ 10 active/i);
  });
});
