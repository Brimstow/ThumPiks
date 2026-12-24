import React, { useEffect } from 'react';
import { Navigate, useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { consumePostAuthRedirect } from '../utils/safeRedirect';

interface ProtectedRouteProps {
  children: React.ReactNode;
}

const ProtectedRoute: React.FC<ProtectedRouteProps> = ({ children }) => {
  const { isAuthenticated, loading } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();

  useEffect(() => {
    if (loading || !isAuthenticated) {
      return;
    }

    const params = new URLSearchParams(location.search);
    if (params.get('oauth') !== '1') {
      return;
    }

    const stored = consumePostAuthRedirect();
    if (stored) {
      navigate(stored.to, {
        replace: true,
        ...(stored.state !== undefined ? { state: stored.state } : {}),
      });
      return;
    }

    params.delete('oauth');
    const nextSearch = params.toString();
    navigate(
      `${location.pathname}${nextSearch ? `?${nextSearch}` : ''}${location.hash}`,
      { replace: true }
    );
  }, [
    isAuthenticated,
    loading,
    location.pathname,
    location.search,
    location.hash,
    navigate,
  ]);

  // Show loading indicator while AuthContext checks auth (once, on app mount)
  if (loading) {
    return (
      <div className="flex justify-center items-center h-screen bg-white dark:bg-gray-900">
        <div className="text-gray-900 dark:text-white">Loading...</div>
      </div>
    );
  }

  // If not authenticated, redirect to login and preserve attempted path for return-to
  if (!isAuthenticated) {
    return <Navigate to="/login" state={{ from: location }} replace />;
  }

  return <>{children}</>;
};

export default ProtectedRoute;
