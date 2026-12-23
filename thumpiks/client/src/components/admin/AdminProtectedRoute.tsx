import React, { useEffect, useState } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { adminAuthService } from '../../services/admin/adminAuthService';
import { clearAdminAuth } from '../../services/admin/adminApiClient';

interface AdminProtectedRouteProps {
  children: React.ReactNode;
  requiredPermissions?: string[];
}

interface VerifiedAdmin {
  permissions?: string[];
}

const AdminProtectedRoute: React.FC<AdminProtectedRouteProps> = ({
  children,
  requiredPermissions = [],
}) => {
  const location = useLocation();
  const [status, setStatus] = useState<'loading' | 'authorized' | 'unauthorized' | 'forbidden'>('loading');

  useEffect(() => {
    let cancelled = false;

    async function verifySession() {
      try {
        const result = await adminAuthService.getCurrentAdmin();
        if (cancelled) return;

        if (!result.success || !result.data) {
          clearAdminAuth();
          setStatus('unauthorized');
          return;
        }

        const adminUser = result.data as VerifiedAdmin;
        if (requiredPermissions.length > 0) {
          const userPermissions = adminUser.permissions || [];
          const hasAllPermissions = requiredPermissions.every(
            permission =>
              userPermissions.includes('*') || userPermissions.includes(permission)
          );
          if (!hasAllPermissions) {
            setStatus('forbidden');
            return;
          }
        }

        setStatus('authorized');
      } catch {
        if (cancelled) return;
        clearAdminAuth();
        setStatus('unauthorized');
      }
    }

    verifySession();
    return () => {
      cancelled = true;
    };
  }, [requiredPermissions]);

  if (status === 'loading') {
    return (
      <div className="flex h-screen items-center justify-center bg-[#020817] text-slate-100">
        <div className="animate-spin rounded-full h-8 w-8 border-2 border-[#2563ff] border-t-transparent" />
      </div>
    );
  }

  if (status === 'unauthorized') {
    return <Navigate to="/admin/login" state={{ from: location }} replace />;
  }

  if (status === 'forbidden') {
    return <Navigate to="/admin" replace />;
  }

  return <>{children}</>;
};

export default AdminProtectedRoute;
