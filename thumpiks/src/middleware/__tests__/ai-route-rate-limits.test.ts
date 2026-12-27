// ── Mocks (hoisted) ─────────────────────────────────────────────────

jest.mock('../auth.middleware', () => ({
  authenticateToken: jest.fn((_req, _res, next) => next()),
  authenticateWithScope: jest.fn(
    () => (_req: unknown, _res: unknown, next: () => void) => next()
  ),
}));

jest.mock('../security.middleware', () => ({
  userAiChatRateLimit: jest.fn((_req, _res, next) => next()),
  userAiRateLimit: jest.fn((_req, _res, next) => next()),
}));

jest.mock('../../modules/global-chat/global-chat.controller', () => ({
  streamGlobalChat: jest.fn(),
  createSession: jest.fn(),
  listSessions: jest.fn(),
  getSession: jest.fn(),
  escalateSession: jest.fn(),
  archiveSession: jest.fn(),
}));

jest.mock('../../modules/editor-chat/editor-chat.controller', () => ({
  streamEditorChat: jest.fn(),
}));

jest.mock('../../modules/editor-command/editor-command.controller', () => ({
  parseEditorCommand: jest.fn(),
}));

jest.mock('../../modules/visual-search/visual-search.controller', () => ({
  searchByImage: jest.fn(),
  searchByText: jest.fn(),
  indexThumbnail: jest.fn(),
  indexBatch: jest.fn(),
  healthCheck: jest.fn(),
  resolveUrl: jest.fn(),
}));

jest.mock('../../modules/vision/vision.controller', () => ({
  describeImage: jest.fn(),
  searchImages: jest.fn(),
  getHistory: jest.fn(),
}));

jest.mock('../../modules/brand-kit/brand-kit.controller', () => ({
  getBrandKit: jest.fn(),
  extractBrandFromWebsite: jest.fn(),
  generateBrandWithAI: jest.fn(),
  addLogo: jest.fn(),
  updateLogo: jest.fn(),
  deleteLogo: jest.fn(),
  setPrimaryLogo: jest.fn(),
  addColorPalette: jest.fn(),
  updateColorPalette: jest.fn(),
  deleteColorPalette: jest.fn(),
  addColorToPalette: jest.fn(),
  removeColorFromPalette: jest.fn(),
  addFont: jest.fn(),
  updateFont: jest.fn(),
  deleteFont: jest.fn(),
  updateBrandVoice: jest.fn(),
  resetBrandVoice: jest.fn(),
  addPhoto: jest.fn(),
  updatePhoto: jest.fn(),
  deletePhoto: jest.fn(),
  addGraphic: jest.fn(),
  updateGraphic: jest.fn(),
  deleteGraphic: jest.fn(),
  addIcon: jest.fn(),
  updateIcon: jest.fn(),
  deleteIcon: jest.fn(),
  addStyle: jest.fn(),
  updateStyle: jest.fn(),
  deleteStyle: jest.fn(),
  addCustomCategory: jest.fn(),
  deleteCustomCategory: jest.fn(),
}));

import type { Router } from 'express';
import { userAiChatRateLimit, userAiRateLimit } from '../security.middleware';
import globalChatRouter from '../../modules/global-chat/global-chat.routes';
import editorChatRouter from '../../modules/editor-chat/editor-chat.routes';
import editorCommandRouter from '../../modules/editor-command/editor-command.routes';
import visualSearchRouter from '../../modules/visual-search/visual-search.routes';
import visionRouter from '../../modules/vision/vision.routes';
import brandKitRouter from '../../modules/brand-kit/brand-kit.routes';

interface RouteLayer {
  route?: {
    path: string;
    methods: Record<string, boolean>;
    stack: Array<{ handle: unknown }>;
  };
}

function getRouteHandles(
  router: Router,
  method: 'get' | 'post' | 'put' | 'patch' | 'delete',
  path: string
): unknown[] {
  const stack = (router as unknown as { stack: RouteLayer[] }).stack;
  const layer = stack.find(
    entry => entry.route?.path === path && entry.route.methods[method] === true
  );
  if (!layer?.route) {
    throw new Error(`Route ${method.toUpperCase()} ${path} not found`);
  }
  return layer.route.stack.map(s => s.handle);
}

describe('AI route rate limit middleware wiring', () => {
  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('global-chat.routes', () => {
    it('mounts userAiChatRateLimit on POST /stream', () => {
      const handles = getRouteHandles(globalChatRouter, 'post', '/stream');
      expect(handles).toContain(userAiChatRateLimit);
    });

    it('does NOT mount AI rate limiters on GET /sessions', () => {
      const handles = getRouteHandles(globalChatRouter, 'get', '/sessions');
      expect(handles).not.toContain(userAiChatRateLimit);
      expect(handles).not.toContain(userAiRateLimit);
    });
  });

  describe('editor-chat.routes', () => {
    it('mounts userAiChatRateLimit on POST /stream', () => {
      const handles = getRouteHandles(editorChatRouter, 'post', '/stream');
      expect(handles).toContain(userAiChatRateLimit);
    });
  });

  describe('editor-command.routes', () => {
    it('mounts userAiChatRateLimit on POST /', () => {
      const handles = getRouteHandles(editorCommandRouter, 'post', '/');
      expect(handles).toContain(userAiChatRateLimit);
    });
  });

  describe('visual-search.routes', () => {
    it('mounts userAiChatRateLimit on POST /by-text', () => {
      const handles = getRouteHandles(visualSearchRouter, 'post', '/by-text');
      expect(handles).toContain(userAiChatRateLimit);
    });

    it.each(['/by-image', '/index/:thumbnailId', '/index-batch'])(
      'mounts userAiRateLimit on POST %s',
      path => {
        const handles = getRouteHandles(visualSearchRouter, 'post', path);
        expect(handles).toContain(userAiRateLimit);
      }
    );

    it('does NOT mount AI rate limiters on GET /health', () => {
      const handles = getRouteHandles(visualSearchRouter, 'get', '/health');
      expect(handles).not.toContain(userAiChatRateLimit);
      expect(handles).not.toContain(userAiRateLimit);
    });
  });

  describe('vision.routes', () => {
    it('mounts userAiRateLimit on POST /describe', () => {
      const handles = getRouteHandles(visionRouter, 'post', '/describe');
      expect(handles).toContain(userAiRateLimit);
    });

    it('does NOT mount AI rate limiters on GET /history', () => {
      const handles = getRouteHandles(visionRouter, 'get', '/history');
      expect(handles).not.toContain(userAiChatRateLimit);
      expect(handles).not.toContain(userAiRateLimit);
    });
  });

  describe('brand-kit.routes', () => {
    it.each(['/generate-brand', '/extract-from-url'])(
      'mounts userAiRateLimit on POST %s',
      path => {
        const handles = getRouteHandles(brandKitRouter, 'post', path);
        expect(handles).toContain(userAiRateLimit);
      }
    );

    it('does NOT mount AI rate limiters on GET /', () => {
      const handles = getRouteHandles(brandKitRouter, 'get', '/');
      expect(handles).not.toContain(userAiChatRateLimit);
      expect(handles).not.toContain(userAiRateLimit);
    });
  });
});
