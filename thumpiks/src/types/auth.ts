import { Request } from 'express';
import { SubscriptionPlan } from '../modules/subscription/subscription.config';
import type { ApiKeyAuthContext } from '../modules/api-keys/types';

// User roles for authorization
export type UserRole = 'admin' | 'user';

// Feature keys derived from subscription plan features
export type FeatureKey = keyof SubscriptionPlan['features'];

// Permission types for fine-grained access control
export type Permission =
  | 'thumbnails:read'
  | 'thumbnails:write'
  | 'thumbnails:delete'
  | 'projects:read'
  | 'projects:write'
  | 'projects:delete'
  | 'analytics:read'
  | 'social:share'
  | 'admin:manage';

// Secure user context with read-only properties
export interface SecureUser {
  readonly id: string;
  readonly email: string;
  readonly name?: string;
  readonly role: UserRole;
  readonly permissions: ReadonlyArray<Permission>;
  readonly sessionId: string;
  readonly lastActivity: Date;
}

// Security context for request tracking
export interface SecurityContext {
  readonly requestId: string;
  readonly clientIP: string;
  readonly userAgent: string;
  readonly timestamp: Date;
  readonly rateLimitInfo?: {
    remaining: number;
    reset: Date;
  };
}

// Enhanced AuthRequest with security features
export interface AuthRequest extends Request {
  user?: SecureUser;
  authKind?: 'session' | 'api_key';
  apiKey?: ApiKeyAuthContext;
  security?: SecurityContext;
  subscription?: {
    id: string;
    planType: string;
    creditsBalance: number;
    status: string;
  };
  planFeatures?: SubscriptionPlan['features'];
}

// Token payload for JWT
export interface TokenPayload {
  userId: string;
  email: string;
  type: 'access' | 'refresh';
  sessionId: string;
  role: UserRole;
  permissions: Permission[];
  iat?: number;
  exp?: number;
}

// API Response types for consistency
export interface ApiResponse<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
  timestamp: string;
  requestId?: string;
}

// Pagination interface
export interface PaginationParams {
  page?: number;
  limit?: number;
  sortBy?: string;
  sortOrder?: 'asc' | 'desc';
}

// Base controller response structure
export interface BaseResponse {
  status: number;
  message: string;
  timestamp: string;
}
