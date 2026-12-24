const mockLogin = jest.fn();
const mockRegister = jest.fn();
const mockUseAuth = jest.fn();

jest.mock('../../../contexts/AuthContext', () => ({
  __esModule: true,
  useAuth: () => mockUseAuth(),
}));

jest.mock('../../../config/environment', () => ({
  __esModule: true,
  OAUTH_URLS: {
    google: 'http://localhost:8550/api/auth/google',
  },
}));

jest.mock('../UsernameInput', () => ({
  __esModule: true,
  default: ({
    value,
    onChange,
  }: {
    value: string;
    onChange: (value: string) => void;
    fullName: string;
    email: string;
  }) => {
    const ReactModule = require('react') as typeof import('react');
    return ReactModule.createElement('input', {
      id: 'username',
      'aria-label': 'Username',
      'data-testid': 'mock-username-input',
      value,
      onChange: (e: React.ChangeEvent<HTMLInputElement>) =>
        onChange(e.target.value),
    });
  },
}));

jest.mock('../PasswordStrengthMeter', () => ({
  __esModule: true,
  default: ({ password }: { password: string; showRequirements?: boolean }) => {
    const ReactModule = require('react') as typeof import('react');
    return ReactModule.createElement(
      'div',
      { 'data-testid': 'mock-password-strength' },
      password
    );
  },
}));

import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  MemoryRouter,
  Route,
  Routes,
  useLocation,
  type InitialEntry,
  type Location,
} from 'react-router-dom';
import '@testing-library/jest-dom';
import Login from '../Login';
import Register from '../Register';
import {
  POST_AUTH_REDIRECT_STORAGE_KEY,
  savePostAuthRedirect,
} from '../../../utils/safeRedirect';

const locationRef: { current: Location | null } = { current: null };

const RouteSpy: React.FC<{ testId: string; label: string }> = ({
  testId,
  label,
}) => {
  locationRef.current = useLocation();
  return <div data-testid={testId}>{label}</div>;
};

const renderAuthRoutes = (initialEntries: InitialEntry[]) =>
  render(
    <MemoryRouter initialEntries={initialEntries}>
      <Routes>
        <Route path="/login" element={<Login />} />
        <Route path="/register" element={<Register />} />
        <Route
          path="/dashboard/preset-editor/custom"
          element={
            <RouteSpy testId="preset-editor-page" label="Preset Editor" />
          }
        />
        <Route
          path="/dashboard"
          element={<RouteSpy testId="dashboard-page" label="Dashboard" />}
        />
      </Routes>
    </MemoryRouter>
  );

describe('auth redirect flows', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    window.sessionStorage.clear();
    locationRef.current = null;
    mockUseAuth.mockReturnValue({
      login: mockLogin,
      register: mockRegister,
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    window.sessionStorage.clear();
  });

  describe('Login', () => {
    it('navigates to validated deep link with query, hash, and state on login and clears stale OAuth redirect', async () => {
      mockLogin.mockResolvedValueOnce({ success: true });

      savePostAuthRedirect({
        to: '/dashboard/stale-target',
        state: { stale: true },
        fromRedirect: true,
      });

      const presetState = { width: 1280, height: 720 };
      renderAuthRoutes([
        {
          pathname: '/login',
          state: {
            from: {
              pathname: '/dashboard/preset-editor/custom',
              search: '?mode=fast',
              hash: '#top',
              state: presetState,
            },
          },
        },
      ]);

      fireEvent.change(screen.getByLabelText(/username or email/i), {
        target: { value: 'creator@example.com' },
      });
      fireEvent.change(screen.getByLabelText(/^password/i), {
        target: { value: 'StrongPass123!' },
      });
      fireEvent.click(screen.getByRole('button', { name: /^sign in$/i }));

      await waitFor(() => {
        expect(screen.getByTestId('preset-editor-page')).toBeInTheDocument();
      });

      expect(mockLogin).toHaveBeenCalledWith(
        'creator@example.com',
        'StrongPass123!'
      );
      expect(locationRef.current?.pathname).toBe(
        '/dashboard/preset-editor/custom'
      );
      expect(locationRef.current?.search).toBe('?mode=fast');
      expect(locationRef.current?.hash).toBe('#top');
      expect(locationRef.current?.state).toEqual(presetState);
      expect(
        window.sessionStorage.getItem(POST_AUTH_REDIRECT_STORAGE_KEY)
      ).toBeNull();
    });

    it('forwards only { from } when clicking "Create account" and strips unrelated keys like flash', async () => {
      const from = {
        pathname: '/dashboard/preset-editor/custom',
        search: '?mode=fast',
        state: { width: 1280, height: 720 },
      };

      render(
        <MemoryRouter
          initialEntries={[
            {
              pathname: '/login',
              state: {
                from,
                flash: 'Session expired',
              },
            },
          ]}
        >
          <Routes>
            <Route path="/login" element={<Login />} />
            <Route
              path="/register"
              element={
                <RouteSpy testId="register-spy" label="Register Target" />
              }
            />
          </Routes>
        </MemoryRouter>
      );

      fireEvent.click(screen.getByRole('button', { name: /create account/i }));

      await waitFor(() => {
        expect(screen.getByTestId('register-spy')).toBeInTheDocument();
      });
      expect(locationRef.current?.pathname).toBe('/register');
      expect(locationRef.current?.state).toEqual({ from });
      expect(
        (locationRef.current?.state as Record<string, unknown>)?.flash
      ).toBeUndefined();
    });

    it('saves validated { to, state, savedAt } redirect to sessionStorage when clicking "Sign in with Google"', () => {
      const presetState = { width: 1280, height: 720 };
      renderAuthRoutes([
        {
          pathname: '/login',
          state: {
            from: {
              pathname: '/dashboard/preset-editor/custom',
              search: '?mode=fast',
              hash: '#top',
              state: presetState,
            },
          },
        },
      ]);

      const originalConsoleError = console.error;
      const consoleErrorSpy = jest
        .spyOn(console, 'error')
        .mockImplementation((...args: unknown[]) => {
          const first = args[0];
          const message =
            first instanceof Error ? first.message : String(first ?? '');
          if (message.includes('Not implemented: navigation')) {
            return;
          }
          originalConsoleError(...args);
        });

      try {
        fireEvent.click(
          screen.getByRole('button', { name: /sign in with google/i })
        );
      } finally {
        consoleErrorSpy.mockRestore();
      }

      const raw = window.sessionStorage.getItem(POST_AUTH_REDIRECT_STORAGE_KEY);
      expect(raw).not.toBeNull();
      const parsed = JSON.parse(raw as string) as {
        to: string;
        state: unknown;
        savedAt: number;
      };
      expect(parsed.to).toBe('/dashboard/preset-editor/custom?mode=fast#top');
      expect(parsed.state).toEqual(presetState);
      expect(typeof parsed.savedAt).toBe('number');
    });
  });

  describe('Register', () => {
    it('navigates to validated deep link with state on signup and clears stale OAuth redirect', async () => {
      mockRegister.mockResolvedValueOnce({ success: true });

      savePostAuthRedirect({
        to: '/dashboard/stale-target',
        state: { stale: true },
        fromRedirect: true,
      });

      const presetState = { width: 1280, height: 720 };
      renderAuthRoutes([
        {
          pathname: '/register',
          state: {
            from: {
              pathname: '/dashboard/preset-editor/custom',
              state: presetState,
            },
          },
        },
      ]);

      fireEvent.change(screen.getByLabelText(/^full name/i), {
        target: { value: 'Jane Creator' },
      });
      fireEvent.change(screen.getByLabelText(/^email address/i), {
        target: { value: 'jane@example.com' },
      });
      fireEvent.change(screen.getByTestId('mock-username-input'), {
        target: { value: 'janecreator' },
      });
      fireEvent.change(screen.getByLabelText(/^password/i), {
        target: { value: 'StrongPass123!' },
      });
      fireEvent.change(screen.getByLabelText(/^confirm password/i), {
        target: { value: 'StrongPass123!' },
      });

      fireEvent.click(screen.getByRole('button', { name: /create account/i }));

      await waitFor(() => {
        expect(screen.getByTestId('preset-editor-page')).toBeInTheDocument();
      });

      expect(mockRegister).toHaveBeenCalledWith(
        'jane@example.com',
        'StrongPass123!',
        'Jane Creator',
        'janecreator'
      );
      expect(locationRef.current?.pathname).toBe(
        '/dashboard/preset-editor/custom'
      );
      expect(locationRef.current?.state).toEqual(presetState);
      expect(
        window.sessionStorage.getItem(POST_AUTH_REDIRECT_STORAGE_KEY)
      ).toBeNull();
    });

    it('forwards only { from } when clicking "Sign in" and strips unrelated keys', async () => {
      const from = {
        pathname: '/dashboard/preset-editor/custom',
        state: { width: 1280, height: 720 },
      };

      render(
        <MemoryRouter
          initialEntries={[
            {
              pathname: '/register',
              state: {
                from,
                flash: 'Invite banner',
              },
            },
          ]}
        >
          <Routes>
            <Route path="/register" element={<Register />} />
            <Route
              path="/login"
              element={<RouteSpy testId="login-spy" label="Login Target" />}
            />
          </Routes>
        </MemoryRouter>
      );

      fireEvent.click(screen.getByRole('button', { name: /^sign in$/i }));

      await waitFor(() => {
        expect(screen.getByTestId('login-spy')).toBeInTheDocument();
      });
      expect(locationRef.current?.pathname).toBe('/login');
      expect(locationRef.current?.state).toEqual({ from });
      expect(
        (locationRef.current?.state as Record<string, unknown>)?.flash
      ).toBeUndefined();
    });
  });
});
