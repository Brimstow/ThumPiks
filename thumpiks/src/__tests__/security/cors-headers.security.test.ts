import request from 'supertest';
import express from 'express';
import cors from 'cors';
import type { Request, Response } from 'express';
import { createServer } from 'http';
import * as fs from 'fs';
import * as path from 'path';
import {
  securityHeaders,
  sanitizeInput,
} from '../../middleware/security.middleware';
const ROOT = path.resolve(__dirname, '../../..');
describe('Security - CORS & Headers', () => {
  test('sets security headers', async () => {
    const app = express();
    app.use(securityHeaders);
    app.use(sanitizeInput);
    app.get('/t', (_r: Request, res: Response) => res.json({ ok: true }));
    const r = await request(createServer(app)).get('/t');
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['strict-transport-security']).toBeTruthy();
    expect(r.headers['content-security-policy']).toBeTruthy();
    expect(r.headers['x-powered-by']).toBeUndefined();
  });
  test('netlify COOP/COEP headers configured', () => {
    const c = fs.readFileSync(
      path.join(ROOT, 'client', 'netlify.toml'),
      'utf-8'
    );
    expect(c).toContain('Cross-Origin-Opener-Policy = "same-origin"');
    expect(c).toContain('Cross-Origin-Embedder-Policy = "credentialless"');
  });
  test('CORS not wildcard', () => {
    const e = fs.readFileSync(path.join(ROOT, '.env.example'), 'utf-8');
    expect(e.split('\n').find(l => l.startsWith('CORS_ORIGIN='))).not.toContain(
      '"*"'
    );
  });
  test('HTTPS proxy targets', () => {
    const c = fs.readFileSync(
      path.join(ROOT, 'client', 'netlify.toml'),
      'utf-8'
    );
    expect(
      c.substring(c.indexOf('[context.production.environment]'))
    ).toContain('https://');
  });
  test('CORS allows Idempotency-Key in preflight and exposes Idempotent-Replayed', async () => {
    const serverSrc = fs.readFileSync(
      path.join(ROOT, 'src', 'server.ts'),
      'utf-8'
    );
    const allowedMatch = /allowedHeaders:\s*\[([\s\S]*?)\]/.exec(serverSrc);
    const exposedMatch = /exposedHeaders:\s*\[([\s\S]*?)\]/.exec(serverSrc);
    expect(allowedMatch).not.toBeNull();
    expect(exposedMatch).not.toBeNull();

    const extractQuoted = (raw: string): string[] =>
      Array.from(raw.matchAll(/'([^']+)'/g), m => m[1]!).filter(Boolean);

    const allowedHeaders = extractQuoted(allowedMatch![1]!);
    const exposedHeaders = extractQuoted(exposedMatch![1]!);

    expect(allowedHeaders).toContain('Idempotency-Key');
    expect(exposedHeaders).toContain('Idempotent-Replayed');

    const app = express();
    app.use(
      cors({
        origin: ['http://localhost:8556'],
        credentials: true,
        methods: ['GET', 'POST', 'OPTIONS'],
        allowedHeaders,
        exposedHeaders,
      })
    );
    app.post(
      '/api/thumbnails/generate-variants',
      (_r: Request, res: Response) => {
        res.setHeader('Idempotent-Replayed', 'true');
        res.json({ ok: true });
      }
    );

    const preflight = await request(createServer(app))
      .options('/api/thumbnails/generate-variants')
      .set('Origin', 'http://localhost:8556')
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'Content-Type, Idempotency-Key');

    expect(preflight.status).toBe(204);
    expect(preflight.headers['access-control-allow-headers']).toContain(
      'Idempotency-Key'
    );

    const postRes = await request(createServer(app))
      .post('/api/thumbnails/generate-variants')
      .set('Origin', 'http://localhost:8556')
      .set('Idempotency-Key', 'test-idem-key');

    expect(postRes.status).toBe(200);
    expect(postRes.headers['access-control-expose-headers']).toContain(
      'Idempotent-Replayed'
    );
  });
});
