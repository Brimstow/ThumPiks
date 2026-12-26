import React from 'react';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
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
jest.mock('../utils/api', () => ({
  __esModule: true,
  authPost: (...args: unknown[]) => mockAuthPost(...args),
  authFetch: (...args: unknown[]) => mockAuthFetch(...args),
}));

const mockLogout = jest.fn();
jest.mock('../contexts/AuthContext', () => ({
  __esModule: true,
  useAuth: () => ({
    user: { id: 'u-1', email: 'u1@example.com' },
    isAuthenticated: true,
    loading: false,
    logout: mockLogout,
    login: jest.fn(),
    register: jest.fn(),
  }),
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

describe('PR #27 Frontend Fixes', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    localStorage.clear();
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
});
