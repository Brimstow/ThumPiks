import express, { Request, Response, NextFunction } from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import {
  buildApiCacheKey,
  cacheMiddleware,
  canonicalizeQuery,
  invalidateCacheMiddleware,
} from '../cache.middleware';
import { CacheService } from '../../services/cache.service';
import { AuthRequest, SecureUser } from '../../types/auth';

const createTestUser = (id: string): SecureUser => ({
  id,
  email: `${id}@example.com`,
  role: 'user',
  permissions: ['projects:read', 'projects:write', 'thumbnails:read'],
  sessionId: `session-${id}`,
  lastActivity: new Date('2026-01-01T00:00:00.000Z'),
});

const attachUserFromHeader = (
  req: Request,
  _res: Response,
  next: NextFunction
): void => {
  const userId = req.headers['x-test-user-id'];
  if (typeof userId === 'string' && userId.length > 0) {
    (req as AuthRequest).user = createTestUser(userId);
  }
  next();
};

const flushAsync = async (): Promise<void> => {
  await new Promise(resolve => setImmediate(resolve));
};

describe('cache.middleware', () => {
  let cache: CacheService;

  beforeEach(() => {
    cache = CacheService.getInstance();
    cache.cleanup();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    cache.cleanup();
  });

  describe('buildApiCacheKey and canonicalizeQuery', () => {
    it('uses req.baseUrl + req.path so distinct mounted routers never collide on "/"', () => {
      const projectsReq = {
        baseUrl: '/api/projects',
        path: '/',
        query: {},
        headers: {},
      } as unknown as Request;
      const thumbnailsReq = {
        baseUrl: '/api/thumbnails',
        path: '/',
        query: {},
        headers: {},
      } as unknown as Request;

      const projectsKey = buildApiCacheKey(projectsReq);
      const thumbnailsKey = buildApiCacheKey(thumbnailsReq);

      expect(projectsKey).not.toBeNull();
      expect(thumbnailsKey).not.toBeNull();
      expect(projectsKey).not.toBe(thumbnailsKey);
      expect(projectsKey).toContain(':/api/projects:');
      expect(thumbnailsKey).toContain(':/api/thumbnails:');
    });

    it('canonicalizes query parameter key order while preserving repeated array value order', () => {
      expect(canonicalizeQuery({ b: '2', a: '1' })).toBe(
        canonicalizeQuery({ a: '1', b: '2' })
      );

      const sameOrderReq1 = {
        baseUrl: '/api/projects',
        path: '/',
        query: { b: '2', a: '1' },
        headers: {},
      } as unknown as Request;
      const sameOrderReq2 = {
        baseUrl: '/api/projects',
        path: '/',
        query: { a: '1', b: '2' },
        headers: {},
      } as unknown as Request;
      expect(buildApiCacheKey(sameOrderReq1)).toBe(
        buildApiCacheKey(sameOrderReq2)
      );

      expect(canonicalizeQuery({ page: ['1', '2'] })).not.toBe(
        canonicalizeQuery({ page: ['2', '1'] })
      );

      const req1 = {
        baseUrl: '/api/projects',
        path: '/',
        query: { page: ['1', '2'] },
        headers: {},
      } as unknown as Request;
      const req2 = {
        baseUrl: '/api/projects',
        path: '/',
        query: { page: ['2', '1'] },
        headers: {},
      } as unknown as Request;

      expect(buildApiCacheKey(req1)).not.toBe(buildApiCacheKey(req2));
    });

    it('fails closed when Cookie token or Authorization header is present without verified req.user', () => {
      const cookieReq = {
        baseUrl: '/api/projects',
        path: '/',
        query: {},
        cookies: { token: 'abc' },
        headers: { cookie: 'token=abc' },
      } as unknown as Request;

      const bearerReq = {
        baseUrl: '/api/projects',
        path: '/',
        query: {},
        headers: { authorization: 'Bearer some-jwt-token' },
      } as unknown as Request;

      expect(buildApiCacheKey(cookieReq)).toBeNull();
      expect(buildApiCacheKey(bearerReq)).toBeNull();
    });
  });

  describe('cacheMiddleware HTTP behavior', () => {
    it('isolates cached responses across mounted Express routers on "/"', async () => {
      const app = express();
      const projectsHandler = jest.fn((_req: Request, res: Response) => {
        res.json({ resource: 'projects' });
      });
      const thumbnailsHandler = jest.fn((_req: Request, res: Response) => {
        res.json({ resource: 'thumbnails' });
      });

      const projectsRouter = express.Router();
      projectsRouter.get('/', cacheMiddleware({ ttl: 60 }), projectsHandler);

      const thumbnailsRouter = express.Router();
      thumbnailsRouter.get(
        '/',
        cacheMiddleware({ ttl: 60 }),
        thumbnailsHandler
      );

      app.use('/api/projects', projectsRouter);
      app.use('/api/thumbnails', thumbnailsRouter);

      const projectsRes1 = await request(app).get('/api/projects/');
      const thumbnailsRes1 = await request(app).get('/api/thumbnails/');
      await flushAsync();

      expect(projectsRes1.body).toEqual({ resource: 'projects' });
      expect(thumbnailsRes1.body).toEqual({ resource: 'thumbnails' });

      const projectsRes2 = await request(app).get('/api/projects/');
      const thumbnailsRes2 = await request(app).get('/api/thumbnails/');

      expect(projectsRes2.body).toEqual({ resource: 'projects' });
      expect(thumbnailsRes2.body).toEqual({ resource: 'thumbnails' });
      expect(projectsHandler).toHaveBeenCalledTimes(1);
      expect(thumbnailsHandler).toHaveBeenCalledTimes(1);
    });

    it('shares cache entries for equivalent query parameter orderings', async () => {
      const app = express();
      const handler = jest.fn((req: Request, res: Response) => {
        res.json({ query: req.query });
      });

      app.get('/items', cacheMiddleware({ ttl: 60 }), handler);

      const res1 = await request(app).get('/items?b=2&a=1');
      await flushAsync();
      const res2 = await request(app).get('/items?a=1&b=2');

      expect(res1.status).toBe(200);
      expect(res2.status).toBe(200);
      expect(handler).toHaveBeenCalledTimes(1);
    });

    it('bypasses cache when credentials are present without verified req.user', async () => {
      const app = express();
      app.use(cookieParser());
      const handler = jest.fn((_req: Request, res: Response) => {
        res.json({ count: handler.mock.calls.length });
      });

      const getSpy = jest.spyOn(cache, 'get');
      const setSpy = jest.spyOn(cache, 'set');

      app.get('/api/projects', cacheMiddleware({ ttl: 60 }), handler);

      const cookieRes = await request(app)
        .get('/api/projects')
        .set('Cookie', 'token=abc');
      const bearerRes = await request(app)
        .get('/api/projects')
        .set('Authorization', 'Bearer raw-token');

      expect(cookieRes.body).toEqual({ count: 1 });
      expect(bearerRes.body).toEqual({ count: 2 });
      expect(handler).toHaveBeenCalledTimes(2);
      expect(getSpy).not.toHaveBeenCalled();
      expect(setSpy).not.toHaveBeenCalled();
    });

    it('does not cache non-200 responses, Set-Cookie responses, or Cache-Control: no-store responses', async () => {
      const app = express();
      const createdHandler = jest.fn((_req: Request, res: Response) => {
        res.status(201).json({ created: true });
      });
      const notFoundHandler = jest.fn((_req: Request, res: Response) => {
        res.status(404).json({ error: 'not found' });
      });
      const setCookieHandler = jest.fn((_req: Request, res: Response) => {
        res.setHeader('Set-Cookie', 'session=xyz; HttpOnly');
        res.json({ ok: true });
      });
      const noStoreHandler = jest.fn((_req: Request, res: Response) => {
        res.setHeader('Cache-Control', 'no-store');
        res.json({ secret: true });
      });

      const setSpy = jest.spyOn(cache, 'set');

      app.get('/created', cacheMiddleware({ ttl: 60 }), createdHandler);
      app.get('/missing', cacheMiddleware({ ttl: 60 }), notFoundHandler);
      app.get('/cookie', cacheMiddleware({ ttl: 60 }), setCookieHandler);
      app.get('/nostore', cacheMiddleware({ ttl: 60 }), noStoreHandler);

      await request(app).get('/created').expect(201);
      await request(app).get('/missing').expect(404);
      await request(app).get('/cookie').expect(200);
      await request(app).get('/nostore').expect(200);

      expect(setSpy).not.toHaveBeenCalled();
    });

    it('sets Cache-Control: private, max-age=0, must-revalidate on authenticated cache hits', async () => {
      const app = express();
      app.use(attachUserFromHeader);
      const handler = jest.fn((_req: Request, res: Response) => {
        res.json({ ok: true });
      });

      app.get('/api/projects', cacheMiddleware({ ttl: 60 }), handler);

      const missRes = await request(app)
        .get('/api/projects')
        .set('x-test-user-id', 'user-1');
      await flushAsync();
      expect(missRes.status).toBe(200);
      expect(handler).toHaveBeenCalledTimes(1);

      const hitRes = await request(app)
        .get('/api/projects')
        .set('x-test-user-id', 'user-1');

      expect(hitRes.status).toBe(200);
      expect(hitRes.body).toEqual({ ok: true });
      expect(hitRes.headers['cache-control']).toBe(
        'private, max-age=0, must-revalidate'
      );
      expect(handler).toHaveBeenCalledTimes(1);
    });
  });

  describe('invalidateCacheMiddleware', () => {
    it('evicts only the mutating tenant cache entry while keeping other tenants intact', async () => {
      const app = express();
      app.use(express.json());
      app.use(attachUserFromHeader);

      let user1FetchCount = 0;
      let user2FetchCount = 0;

      const projectsRouter = express.Router();
      projectsRouter.get('/', cacheMiddleware({ ttl: 60 }), (req, res) => {
        const userId = (req as AuthRequest).user?.id;
        if (userId === 'user-1') {
          user1FetchCount += 1;
          res.json({ user: 'user-1', version: user1FetchCount });
          return;
        }
        user2FetchCount += 1;
        res.json({ user: 'user-2', version: user2FetchCount });
      });

      projectsRouter.post(
        '/',
        invalidateCacheMiddleware(['api:v1:u:*:/api/projects*']),
        (_req, res) => {
          res.status(201).json({ created: true });
        }
      );

      app.use('/api/projects', projectsRouter);

      // Populate cache for user-1 and user-2
      const u1First = await request(app)
        .get('/api/projects')
        .set('x-test-user-id', 'user-1');
      const u2First = await request(app)
        .get('/api/projects')
        .set('x-test-user-id', 'user-2');
      await flushAsync();

      expect(u1First.body).toEqual({ user: 'user-1', version: 1 });
      expect(u2First.body).toEqual({ user: 'user-2', version: 1 });

      // Mutate as user-1
      await request(app)
        .post('/api/projects')
        .set('x-test-user-id', 'user-1')
        .send({ name: 'new project' })
        .expect(201);
      await flushAsync();

      // user-1 cache must be evicted; user-2 cache must remain intact
      const u1After = await request(app)
        .get('/api/projects')
        .set('x-test-user-id', 'user-1');
      const u2After = await request(app)
        .get('/api/projects')
        .set('x-test-user-id', 'user-2');

      expect(u1After.body).toEqual({ user: 'user-1', version: 2 });
      expect(u2After.body).toEqual({ user: 'user-2', version: 1 });
      expect(user1FetchCount).toBe(2);
      expect(user2FetchCount).toBe(1);
    });
  });

  describe('disabled cache passthrough', () => {
    it('passes straight through for cacheMiddleware and invalidateCacheMiddleware when disabled', async () => {
      jest.spyOn(cache, 'isEnabled').mockReturnValue(false);
      const getSpy = jest.spyOn(cache, 'get');
      const setSpy = jest.spyOn(cache, 'set');
      const delPatternSpy = jest.spyOn(cache, 'delPattern');

      const app = express();
      app.use(express.json());
      app.use(attachUserFromHeader);

      const getHandler = jest.fn((_req: Request, res: Response) => {
        res.json({ ok: true });
      });

      app.get('/api/projects', cacheMiddleware({ ttl: 60 }), getHandler);
      app.post(
        '/api/projects',
        invalidateCacheMiddleware(['api:v1:u:*:/api/projects*']),
        (_req, res) => {
          res.status(201).json({ created: true });
        }
      );

      await request(app)
        .get('/api/projects')
        .set('x-test-user-id', 'user-1')
        .expect(200);
      await request(app)
        .get('/api/projects')
        .set('x-test-user-id', 'user-1')
        .expect(200);
      await request(app)
        .post('/api/projects')
        .set('x-test-user-id', 'user-1')
        .send({})
        .expect(201);
      await flushAsync();

      expect(getHandler).toHaveBeenCalledTimes(2);
      expect(getSpy).not.toHaveBeenCalled();
      expect(setSpy).not.toHaveBeenCalled();
      expect(delPatternSpy).not.toHaveBeenCalled();
    });
  });
});
