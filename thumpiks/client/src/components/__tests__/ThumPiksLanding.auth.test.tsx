import React from 'react';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import '@testing-library/jest-dom';

const mockNavigate = jest.fn();
jest.mock('react-router-dom', () => {
  const actual = jest.requireActual('react-router-dom');
  return {
    ...actual,
    useNavigate: () => mockNavigate,
  };
});

const mockUseAuth = jest.fn();
jest.mock('../../contexts/AuthContext', () => ({
  __esModule: true,
  useAuth: () => mockUseAuth(),
}));

const mockAuthPost = jest.fn();
jest.mock('../../utils/api', () => ({
  __esModule: true,
  authPost: (...args: unknown[]) => mockAuthPost(...args),
}));

jest.mock('../AnimatedBackground', () => ({
  __esModule: true,
  default: () => <div data-testid="animated-background" />,
}));

jest.mock('../auth/ForgotPasswordModal', () => ({
  __esModule: true,
  default: () => null,
}));

jest.mock('../auth/UsernameInput', () => ({
  __esModule: true,
  default: ({ value, onChange }: { value: string; onChange: (v: string) => void }) => (
    <input data-testid="username-input" value={value} onChange={e => onChange(e.target.value)} />
  ),
}));

jest.mock('../shared/BetaPhaseBanner', () => ({
  __esModule: true,
  default: () => <div data-testid="beta-phase-banner" />,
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
        return (props: any) =>
          ReactActual.createElement('span', { 'data-testid': `icon-${prop}`, ...props }, String(prop));
      },
    }
  );
});

jest.mock('../../hooks/usePricingData', () => ({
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

import { ThumPiksLanding } from '../ThumPiksLanding';

const renderLanding = () => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <ThumPiksLanding />
      </MemoryRouter>
    </QueryClientProvider>
  );
};

describe('ThumPiksLanding - PR #26 AuthContext contract', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    localStorage.clear();
    mockAuthPost.mockResolvedValue({
      ok: true,
      json: async () => ({ success: false, error: 'Stubbed in test' }),
    });
    global.fetch = jest.fn(() =>
      Promise.resolve({ ok: true, json: async () => ({ reviews: [] }) })
    ) as unknown as typeof fetch;
  });

  it('navigates to /dashboard on CTA click when useAuth().isAuthenticated is true even with no localStorage token', () => {
    localStorage.removeItem('token');
    mockUseAuth.mockReturnValue({
      user: { id: 'u1', email: 'auth@example.com' },
      isAuthenticated: true,
      login: jest.fn(),
      register: jest.fn(),
      loading: false,
    });

    renderLanding();
    const getStartedButtons = screen.getAllByText(/Get Started/);
    fireEvent.click(getStartedButtons[0]);

    expect(mockNavigate).toHaveBeenCalledWith('/dashboard');
    expect(screen.queryByText('Create your account')).not.toBeInTheDocument();
  });

  it('does not open signup modal on Generate Thumbnail when useAuth().isAuthenticated is true even with no localStorage token', async () => {
    localStorage.removeItem('token');
    mockUseAuth.mockReturnValue({
      user: { id: 'u1', email: 'auth@example.com' },
      isAuthenticated: true,
      login: jest.fn(),
      register: jest.fn(),
      loading: false,
    });

    renderLanding();
    const input = screen.getByPlaceholderText(/Drop link to your/);
    fireEvent.change(input, { target: { value: 'https://youtube.com/watch?v=abc' } });

    await act(async () => {
      fireEvent.click(screen.getByText('Generate Thumbnail'));
      await Promise.resolve();
    });

    expect(screen.queryByText('Create your account')).not.toBeInTheDocument();
    expect(mockAuthPost).toHaveBeenCalled();
  });

  it('opens signup modal on CTA click when useAuth().isAuthenticated is false even if a stale localStorage token exists', () => {
    localStorage.setItem('token', 'stale-legacy-token');
    mockUseAuth.mockReturnValue({
      user: null,
      isAuthenticated: false,
      login: jest.fn(),
      register: jest.fn(),
      loading: false,
    });

    renderLanding();
    const getStartedButtons = screen.getAllByText(/Get Started/);
    fireEvent.click(getStartedButtons[0]);

    expect(mockNavigate).not.toHaveBeenCalledWith('/dashboard');
    expect(screen.getByText('Create your account')).toBeInTheDocument();
  });
});

describe('ThumPiksLanding - Qodo d2759a07 auth loading deferral', () => {
  const renderWithRerender = () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const ui = (
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <ThumPiksLanding />
        </MemoryRouter>
      </QueryClientProvider>
    );
    const result = render(ui);
    return {
      ...result,
      rerenderLanding: () => result.rerender(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <ThumPiksLanding />
          </MemoryRouter>
        </QueryClientProvider>
      ),
    };
  };

  beforeEach(() => {
    jest.clearAllMocks();
    localStorage.clear();
    mockAuthPost.mockResolvedValue({
      ok: true,
      json: async () => ({ success: false, error: 'Stubbed in test' }),
    });
    global.fetch = jest.fn(() =>
      Promise.resolve({ ok: true, json: async () => ({ reviews: [] }) })
    ) as unknown as typeof fetch;
  });

  it('defers CTA click during auth.loading and navigates to /dashboard once when auth resolves authenticated', () => {
    mockUseAuth.mockReturnValue({
      user: null,
      isAuthenticated: false,
      login: jest.fn(),
      register: jest.fn(),
      loading: true,
    });

    const { rerenderLanding } = renderWithRerender();
    const getStartedButtons = screen.getAllByText(/Get Started/);
    fireEvent.click(getStartedButtons[0]);

    expect(screen.queryByText('Create your account')).not.toBeInTheDocument();
    expect(mockNavigate).not.toHaveBeenCalledWith('/dashboard');

    mockUseAuth.mockReturnValue({
      user: { id: 'u1', email: 'auth@example.com' },
      isAuthenticated: true,
      login: jest.fn(),
      register: jest.fn(),
      loading: false,
    });
    rerenderLanding();

    expect(mockNavigate).toHaveBeenCalledTimes(1);
    expect(mockNavigate).toHaveBeenCalledWith('/dashboard');
    expect(screen.queryByText('Create your account')).not.toBeInTheDocument();
  });

  it('defers CTA click during auth.loading and opens signup modal when auth resolves unauthenticated', () => {
    mockUseAuth.mockReturnValue({
      user: null,
      isAuthenticated: false,
      login: jest.fn(),
      register: jest.fn(),
      loading: true,
    });

    const { rerenderLanding } = renderWithRerender();
    const getStartedButtons = screen.getAllByText(/Get Started/);
    fireEvent.click(getStartedButtons[0]);

    expect(screen.queryByText('Create your account')).not.toBeInTheDocument();

    mockUseAuth.mockReturnValue({
      user: null,
      isAuthenticated: false,
      login: jest.fn(),
      register: jest.fn(),
      loading: false,
    });
    rerenderLanding();

    expect(screen.getByText('Create your account')).toBeInTheDocument();
    expect(mockNavigate).not.toHaveBeenCalledWith('/dashboard');
  });

  it('defers Generate Thumbnail submit during auth.loading and triggers generation when auth resolves authenticated', async () => {
    mockUseAuth.mockReturnValue({
      user: null,
      isAuthenticated: false,
      login: jest.fn(),
      register: jest.fn(),
      loading: true,
    });

    const { rerenderLanding } = renderWithRerender();
    const input = screen.getByPlaceholderText(/Drop link to your/);
    fireEvent.change(input, { target: { value: 'https://youtube.com/watch?v=deferred' } });

    await act(async () => {
      fireEvent.click(screen.getByText('Generate Thumbnail'));
      await Promise.resolve();
    });

    expect(screen.queryByText('Create your account')).not.toBeInTheDocument();
    expect(mockAuthPost).not.toHaveBeenCalled();

    mockUseAuth.mockReturnValue({
      user: { id: 'u1', email: 'auth@example.com' },
      isAuthenticated: true,
      login: jest.fn(),
      register: jest.fn(),
      loading: false,
    });
    await act(async () => {
      rerenderLanding();
      await Promise.resolve();
    });

    expect(screen.queryByText('Create your account')).not.toBeInTheDocument();
    expect(mockAuthPost).toHaveBeenCalled();
  });
});
