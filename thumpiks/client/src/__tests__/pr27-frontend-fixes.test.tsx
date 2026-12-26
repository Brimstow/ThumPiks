import React from 'react';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { TooltipProvider } from '@radix-ui/react-tooltip';
import '@testing-library/jest-dom';
import fs from 'fs';
import path from 'path';

const mockNavigate = jest.fn();
jest.mock('react-router-dom', () => {
  const actual = jest.requireActual('react-router-dom');
  return {
    ...actual,
    useNavigate: () => mockNavigate,
  };
});

const mockAuthPost = jest.fn();
const mockAuthFetch = jest.fn();
const mockAuthGet = jest.fn();
const mockClearSessionHint = jest.fn();
jest.mock('../utils/api', () => ({
  __esModule: true,
  authPost: (...args: unknown[]) => mockAuthPost(...args),
  authFetch: (...args: unknown[]) => mockAuthFetch(...args),
  authGet: (...args: unknown[]) => mockAuthGet(...args),
  publicPost: jest.fn(),
  setTokenExpiration: jest.fn(),
  clearSessionHint: (...args: unknown[]) => mockClearSessionHint(...args),
}));

const mockLogout = jest.fn();
const mockAuthState = {
  user: { id: 'u-1', email: 'u1@example.com', name: 'Test User' } as any,
  isAuthenticated: true,
  loading: false,
};
jest.mock('../contexts/AuthContext', () => {
  const actual = jest.requireActual('../contexts/AuthContext');
  return {
    __esModule: true,
    ...actual,
    useAuth: () => ({
      user: mockAuthState.user,
      isAuthenticated: mockAuthState.isAuthenticated,
      loading: mockAuthState.loading,
      logout: mockLogout,
      login: jest.fn(),
      register: jest.fn(),
    }),
  };
});

jest.mock('../services/account.service', () => ({
  __esModule: true,
  getSubscription: jest.fn().mockResolvedValue(null),
}));

jest.mock('../hooks/useDarkMode', () => ({
  __esModule: true,
  useDarkMode: () => ({ mode: 'dark', setMode: jest.fn() }),
}));

jest.mock('../features/onboarding', () => ({
  __esModule: true,
  useOnboarding: () => ({
    prefs: { quickEditOverlayEnabled: true },
    setQuickEditOverlayEnabled: jest.fn(),
    resetOnboarding: jest.fn(),
  }),
}));

jest.mock('../components/AnimatedBackground', () => ({
  __esModule: true,
  default: () => <div />,
}));

jest.mock('../components/auth/ForgotPasswordModal', () => ({
  __esModule: true,
  default: () => null,
}));

jest.mock('../components/auth/UsernameInput', () => ({
  __esModule: true,
  default: () => <input />,
}));

jest.mock('../components/shared/BetaPhaseBanner', () => ({
  __esModule: true,
  default: () => <div />,
}));

jest.mock('framer-motion', () => {
  const ReactActual = require('react');
  return {
    __esModule: true,
    motion: {
      div: ReactActual.forwardRef(({ children, animate, initial, exit, transition, style, ...props }: any, ref: any) => (
        <div ref={ref} style={style} {...props}>{children}</div>
      )),
      span: ReactActual.forwardRef(({ children, animate, transition, ...props }: any, ref: any) => (
        <span ref={ref} {...props}>{children}</span>
      )),
    },
    AnimatePresence: ({ children }: { children: any }) => <>{children}</>,
  };
});

jest.mock('lucide-react', () => {
  const ReactActual = require('react');
  return new Proxy(
    { __esModule: true },
    {
      get: (target: any, prop: string) => {
        if (prop in target) return target[prop];
        return (props: any) => ReactActual.createElement('span', props, String(prop));
      },
    }
  );
});

jest.mock('../hooks/usePricingData', () => ({
  __esModule: true,
  usePricingData: () => ({
    phase: { id: 'production', name: 'Production', badge: '', discountPercentMonthly: 0, discountPercentAnnual: 0 },
    spotsLeft: null,
    spotsTotal: null,
    endsAt: null,
    plans: [],
    creditPacks: [],
    faqs: [],
    loading: false,
    error: null,
  }),
  prefetchPricingData: jest.fn(),
}));

import SharedThumbnailPage from '../components/SharedThumbnailPage';
import { ThumPiksLanding } from '../components/ThumPiksLanding';
import SettingsTab from '../components/account/SettingsTab';
import AccountDropdown from '../components/account/AccountDropdown';
const RealAuthModule = jest.requireActual('../contexts/AuthContext');

describe('PR #27 Frontend Fixes', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    localStorage.clear();
    mockLogout.mockReset();
    mockLogout.mockResolvedValue({ success: true });
    mockAuthState.user = { id: 'u-1', email: 'u1@example.com', name: 'Test User' };
    mockAuthState.isAuthenticated = true;
    mockAuthState.loading = false;
  });

  it('H-3: SharedThumbnailPage safely renders fallback creator name when thumbnail.user is missing', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        thumbnail: {
          id: 't-1',
          title: 'My Shared Thumbnail',
          imageUrl: 'https://res.cloudinary.com/demo/wm.png',
          prompt: 'Clean prompt',
          createdAt: '2026-12-01T00:00:00Z',
          // user intentionally omitted
        },
      }),
    }) as unknown as typeof fetch;

    render(
      <MemoryRouter initialEntries={['/share/tok-123']}>
        <Routes>
          <Route path="/share/:token" element={<SharedThumbnailPage />} />
        </Routes>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByText(/ThumbnailMaker User/)).toBeInTheDocument();
    });
  });

  it('H-7: ThumPiksLanding calls authPost("/api/thumbnails/generate", ...) and parses await response.json()', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ reviews: [] }),
    }) as unknown as typeof fetch;

    mockAuthPost.mockResolvedValue({
      ok: true,
      json: async () => ({
        success: true,
        thumbnailUrl: 'https://res.cloudinary.com/demo/generated.png',
      }),
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <ThumPiksLanding />
        </MemoryRouter>
      </QueryClientProvider>
    );

    const input = screen.getByPlaceholderText(/Drop link to your/);
    fireEvent.change(input, { target: { value: 'https://youtube.com/watch?v=pr27' } });

    await act(async () => {
      fireEvent.click(screen.getByText('Generate Thumbnail'));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockAuthPost).toHaveBeenCalledWith(
      '/api/thumbnails/generate',
      expect.objectContaining({
        videoUrl: 'https://youtube.com/watch?v=pr27',
      })
    );
  });

  it('H-7: SettingsTab calls authFetch("/api/user/account", { method: "DELETE" }) instead of authPost', async () => {
    mockAuthFetch.mockResolvedValue({ ok: true, json: async () => ({}) });

    render(
      <MemoryRouter>
        <SettingsTab />
      </MemoryRouter>
    );

    fireEvent.click(screen.getByRole('button', { name: /Delete Account/i }));
    const confirmInput = screen.getByPlaceholderText('DELETE');
    fireEvent.change(confirmInput, { target: { value: 'DELETE' } });

    const buttons = screen.getAllByRole('button', { name: /Delete Account/i });
    await act(async () => {
      fireEvent.click(buttons[buttons.length - 1]);
      await Promise.resolve();
    });

    expect(mockAuthFetch).toHaveBeenCalledWith(
      '/api/user/account',
      expect.objectContaining({ method: 'DELETE' })
    );
    expect(mockAuthPost).not.toHaveBeenCalledWith('/api/user/account', expect.anything());
  });

  it('M-5: ProjectDetail.tsx navigates to /dashboard/editor/${thumbnail.id} (not /editor/${thumbnail.id})', () => {
    const projectDetailPath = path.resolve(
      __dirname,
      '../components/projects/ProjectDetail.tsx'
    );
    const content = fs.readFileSync(projectDetailPath, 'utf8');

    expect(content).toContain('navigate(`/dashboard/editor/${thumbnail.id}`)');
    expect(content).not.toContain('navigate(`/editor/${thumbnail.id}`)');
  });

  it('AuthContext.logout returns { success: false, error } without clearing local state on 503 or network error', async () => {
    mockAuthGet.mockResolvedValue({
      ok: true,
      json: async () => ({ user: { id: 'u-1', email: 'u1@example.com' } }),
    });
    localStorage.setItem('sessionId', 'sess-keep');

    const RealUseAuth = RealAuthModule.useAuth;
    let capturedAuth: any;
    const Probe = () => {
      capturedAuth = RealUseAuth();
      return <div data-testid="user-email">{capturedAuth.user?.email || 'NONE'}</div>;
    };

    render(
      <MemoryRouter initialEntries={['/dashboard']}>
        <RealAuthModule.AuthProvider>
          <Probe />
        </RealAuthModule.AuthProvider>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByTestId('user-email')).toHaveTextContent('u1@example.com');
    });

    // Case 1: 503 response
    mockAuthPost.mockResolvedValueOnce({
      ok: false,
      status: 503,
      json: async () => ({
        success: false,
        code: 'SESSION_REVOCATION_FAILED',
        error: 'Session revocation unavailable',
      }),
    });

    let res503: any;
    await act(async () => {
      res503 = await capturedAuth.logout();
    });

    expect(res503).toEqual({
      success: false,
      error: expect.any(String),
    });
    expect(screen.getByTestId('user-email')).toHaveTextContent('u1@example.com');
    expect(mockClearSessionHint).not.toHaveBeenCalled();
    expect(localStorage.getItem('sessionId')).toBe('sess-keep');
    expect(mockNavigate).not.toHaveBeenCalledWith('/', expect.anything());

    // Case 2: Network error
    mockAuthPost.mockRejectedValueOnce(new Error('Network down'));

    let resNet: any;
    await act(async () => {
      resNet = await capturedAuth.logout();
    });

    expect(resNet).toEqual({
      success: false,
      error: expect.any(String),
    });
    expect(screen.getByTestId('user-email')).toHaveTextContent('u1@example.com');
    expect(mockClearSessionHint).not.toHaveBeenCalled();
    expect(localStorage.getItem('sessionId')).toBe('sess-keep');
    expect(mockNavigate).not.toHaveBeenCalledWith('/', expect.anything());

    // Case 3: 200 success clears state and navigates to /
    mockAuthPost.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ success: true }),
    });

    let resOk: any;
    await act(async () => {
      resOk = await capturedAuth.logout();
    });

    expect(resOk).toEqual({ success: true });
    expect(screen.getByTestId('user-email')).toHaveTextContent('NONE');
    expect(mockClearSessionHint).toHaveBeenCalled();
    expect(localStorage.getItem('sessionId')).toBeNull();
    expect(mockNavigate).toHaveBeenCalledWith('/', { replace: true, state: null });
  });

  it('AccountDropdown stays open with role="alert" and Retry button when logout fails, and closes after Retry succeeds', async () => {
    mockLogout
      .mockResolvedValueOnce({
        success: false,
        error: 'Failed to revoke session. Please try again.',
      })
      .mockResolvedValueOnce({ success: true });

    render(
      <TooltipProvider>
        <MemoryRouter>
          <AccountDropdown />
        </MemoryRouter>
      </TooltipProvider>
    );

    // Open dropdown -> click Log out -> confirm Log out
    fireEvent.click(screen.getByRole('button', { name: /Account menu/i }));
    fireEvent.click(screen.getByText('Log out'));
    const confirmButtons = screen.getAllByRole('button', { name: /Log out/i });
    await act(async () => {
      fireEvent.click(confirmButtons[confirmButtons.length - 1]);
      await Promise.resolve();
    });

    expect(screen.getByRole('alert')).toHaveTextContent(
      /Failed to revoke session/i
    );
    const retryBtn = screen.getByRole('button', { name: /Retry/i });
    expect(retryBtn).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(retryBtn);
      await Promise.resolve();
    });

    expect(mockLogout).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('SettingsTab surfaces logout failure error instead of silently swallowing it after account deletion', async () => {
    mockAuthFetch.mockResolvedValue({ ok: true, json: async () => ({}) });
    mockLogout.mockResolvedValueOnce({
      success: false,
      error: 'Could not revoke session. Please retry logout.',
    });

    render(
      <MemoryRouter>
        <SettingsTab />
      </MemoryRouter>
    );

    fireEvent.click(screen.getByRole('button', { name: /Delete Account/i }));
    fireEvent.change(screen.getByPlaceholderText('DELETE'), {
      target: { value: 'DELETE' },
    });
    const buttons = screen.getAllByRole('button', { name: /Delete Account/i });
    await act(async () => {
      fireEvent.click(buttons[buttons.length - 1]);
      await Promise.resolve();
    });

    expect(mockLogout).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('alert')).toHaveTextContent(
      /Could not revoke session/i
    );
  });
});
