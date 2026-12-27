import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';

const mockAuthFetch = jest.fn();
jest.mock('../../../utils/api', () => ({
  __esModule: true,
  authFetch: (...args: unknown[]) => mockAuthFetch(...args),
}));

jest.mock('lucide-react', () => {
  const ReactActual = require('react');
  return new Proxy(
    { __esModule: true },
    {
      get: (target: Record<string, unknown>, prop: string) => {
        if (prop in target) return target[prop];
        return (props: Record<string, unknown>) =>
          ReactActual.createElement(
            'span',
            { ...props, 'aria-hidden': 'true' },
            String(prop)
          );
      },
    }
  );
});

import { ApiKeysSection } from '../components/ApiKeysSection';

describe('ApiKeysSection', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: jest.fn().mockResolvedValue(undefined) },
    });
  });

  it('shows empty CLI state pointing to thumpiks auth login and keeps manual keys collapsed by default', async () => {
    mockAuthFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ apiKeys: [] }),
    });

    render(<ApiKeysSection />);

    expect(
      await screen.findByText(/No CLI devices connected yet/i)
    ).toBeInTheDocument();
    expect(
      screen.getAllByText('thumpiks auth login').length
    ).toBeGreaterThanOrEqual(1);
    expect(
      screen.getByRole('button', { name: /Manual API Keys/i })
    ).toHaveAttribute('aria-expanded', 'false');
    expect(
      screen.queryByRole('button', { name: /Create API Key/i })
    ).not.toBeInTheDocument();
  });

  it('renders CLI device rows and performs inline two-step revoke without window.confirm', async () => {
    mockAuthFetch
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          apiKeys: [
            {
              id: 'cli-1',
              userId: 'u1',
              name: 'ThumPiks CLI — Windows',
              keyPrefix: 'tpk_test_abc1234',
              scopes: ['thumbnails:generate', 'thumbnails:read'],
              source: 'cli_device',
              deviceInfo: { os: 'Windows', cliVersion: '1.0.0' },
              lastUsedAt: null,
              expiresAt: null,
              revokedAt: null,
              createdAt: '2026-12-27T00:00:00.000Z',
            },
          ],
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, id: 'cli-1' }),
      });

    render(<ApiKeysSection />);

    expect(
      await screen.findByText('ThumPiks CLI — Windows')
    ).toBeInTheDocument();
    expect(screen.getByText(/Never used/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Revoke' }));
    expect(screen.getByRole('button', { name: 'Confirm' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));

    await waitFor(() => {
      expect(mockAuthFetch).toHaveBeenCalledWith(
        '/api/account/api-keys/cli-1',
        expect.objectContaining({ method: 'DELETE' })
      );
    });
    expect(await screen.findByText('Revoked')).toBeInTheDocument();
  });

  it('expands manual API keys drawer, creates key, displays show-once modal, copies, and clears plaintext on close', async () => {
    mockAuthFetch
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ apiKeys: [] }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          apiKey: {
            id: 'man-1',
            userId: 'u1',
            name: 'CI Runner',
            keyPrefix: 'tpk_test_ci12345',
            scopes: ['thumbnails:generate'],
            source: 'manual',
            deviceInfo: null,
            lastUsedAt: null,
            expiresAt: null,
            revokedAt: null,
            createdAt: '2026-12-27T00:00:00.000Z',
            plaintext: 'tpk_test_demo_modal_placeholder_value',
          },
        }),
      });

    render(<ApiKeysSection />);
    await screen.findByText(/No CLI devices connected yet/i);

    fireEvent.click(screen.getByRole('button', { name: /Manual API Keys/i }));
    fireEvent.click(screen.getByRole('button', { name: /Create API Key/i }));

    fireEvent.change(screen.getByLabelText(/Key Name/i), {
      target: { value: 'CI Runner' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Generate Key/i }));

    const dialog = await screen.findByRole('dialog');
    expect(dialog).toBeInTheDocument();
    expect(screen.getByTestId('api-key-plaintext')).toHaveTextContent(
      'tpk_test_demo_modal_placeholder_value'
    );

    fireEvent.click(screen.getByRole('button', { name: /^Copy$/i }));
    await waitFor(() => {
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
        'tpk_test_demo_modal_placeholder_value'
      );
    });

    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(
      screen.queryByTestId('api-key-plaintext')
    ).not.toBeInTheDocument();
    expect(screen.getByText('CI Runner')).toBeInTheDocument();
    expect(
      screen.getByText(/tpk_test_ci12345/)
    ).toBeInTheDocument();
    expect(
      screen.queryByText(/tpk_test_demo_modal_placeholder_value/)
    ).not.toBeInTheDocument();
  });
});
