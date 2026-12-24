const mockUseAuth = jest.fn();
jest.mock('../../contexts/AuthContext', () => ({
  __esModule: true,
  useAuth: () => mockUseAuth(),
}));

import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import {
  MemoryRouter,
  Route,
  Routes,
  useLocation,
  type Location,
} from 'react-router-dom';
import '@testing-library/jest-dom';
import ProtectedRoute from '../ProtectedRoute';
import {
  POST_AUTH_REDIRECT_STORAGE_KEY,
  savePostAuthRedirect,
} from '../../utils/safeRedirect';

const locationRef: { current: Location | null } = { current: null };

const LocationSpy: React.FC<{ testId: string; label: string }> = ({
  testId,
  label,
}) => {
  locationRef.current = useLocation();
  return <div data-testid={testId}>{label}</div>;
};

const renderProtectedRoute = (initialEntries: string[] = ['/dashboard']) =>
  render(
    <MemoryRouter initialEntries={initialEntries}>
      <Routes>
        <Route
          path="/dashboard/preset-editor/custom"
          element={
            <LocationSpy testId="preset-editor-page" label="Preset Editor" />
          }
        />
        <Route
          path="/dashboard/*"
          element={
            <ProtectedRoute>
              <div>
                Protected Content
                <LocationSpy testId="dashboard-location" label="Dashboard" />
              </div>
            </ProtectedRoute>
          }
        />
        <Route
          path="/login"
          element={<LocationSpy testId="login-page" label="Login Page" />}
        />
      </Routes>
    </MemoryRouter>
  );

describe('ProtectedRoute', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    window.sessionStorage.clear();
    locationRef.current = null;
  });

  it('renders loading indicator and hides protected content while loading', () => {
    mockUseAuth.mockReturnValue({
      isAuthenticated: false,
      loading: true,
    });

    renderProtectedRoute();

    expect(screen.getByText('Loading...')).toBeInTheDocument();
    expect(screen.queryByText('Protected Content')).not.toBeInTheDocument();
    expect(screen.queryByTestId('login-page')).not.toBeInTheDocument();
  });

  it('renders protected child content when authenticated', () => {
    mockUseAuth.mockReturnValue({
      isAuthenticated: true,
      loading: false,
    });

    renderProtectedRoute();

    expect(screen.getByText('Protected Content')).toBeInTheDocument();
    expect(screen.queryByText('Loading...')).not.toBeInTheDocument();
    expect(screen.queryByTestId('login-page')).not.toBeInTheDocument();
  });

  it('redirects unauthenticated users to /login and preserves the attempted location in state.from', () => {
    mockUseAuth.mockReturnValue({
      isAuthenticated: false,
      loading: false,
    });

    renderProtectedRoute(['/dashboard/editor?tab=ai']);

    expect(screen.getByTestId('login-page')).toBeInTheDocument();
    expect(screen.queryByText('Protected Content')).not.toBeInTheDocument();
    expect(locationRef.current).not.toBeNull();
    expect(locationRef.current?.pathname).toBe('/login');

    const state = locationRef.current?.state as { from?: Location } | null;
    expect(state?.from).toMatchObject({
      pathname: '/dashboard/editor',
      search: '?tab=ai',
    });
  });

  it('consumes a saved OAuth redirect at /dashboard?oauth=1 and navigates with exact state', async () => {
    mockUseAuth.mockReturnValue({
      isAuthenticated: true,
      loading: false,
    });

    const presetState = { width: 1080, height: 1920 };
    savePostAuthRedirect({
      to: '/dashboard/preset-editor/custom',
      state: presetState,
      fromRedirect: true,
    });

    renderProtectedRoute(['/dashboard?oauth=1']);

    await waitFor(() => {
      expect(screen.getByTestId('preset-editor-page')).toBeInTheDocument();
    });
    expect(locationRef.current?.pathname).toBe(
      '/dashboard/preset-editor/custom'
    );
    expect(locationRef.current?.state).toEqual(presetState);
    expect(
      window.sessionStorage.getItem(POST_AUTH_REDIRECT_STORAGE_KEY)
    ).toBeNull();
  });

  it('does not consume or clear a saved OAuth redirect when ?oauth=1 is absent', () => {
    mockUseAuth.mockReturnValue({
      isAuthenticated: true,
      loading: false,
    });

    savePostAuthRedirect({
      to: '/dashboard/preset-editor/custom',
      state: { width: 1080, height: 1920 },
      fromRedirect: true,
    });

    renderProtectedRoute(['/dashboard']);

    expect(screen.getByText('Protected Content')).toBeInTheDocument();
    expect(screen.queryByTestId('preset-editor-page')).not.toBeInTheDocument();
    expect(
      window.sessionStorage.getItem(POST_AUTH_REDIRECT_STORAGE_KEY)
    ).not.toBeNull();
  });

  it('strips ?oauth=1 while preserving other query parameters when no redirect is stored', async () => {
    mockUseAuth.mockReturnValue({
      isAuthenticated: true,
      loading: false,
    });

    renderProtectedRoute(['/dashboard?oauth=1&tab=billing']);

    await waitFor(() => {
      expect(locationRef.current?.pathname).toBe('/dashboard');
      expect(locationRef.current?.search).toBe('?tab=billing');
    });
    expect(screen.getByText('Protected Content')).toBeInTheDocument();
  });
});
