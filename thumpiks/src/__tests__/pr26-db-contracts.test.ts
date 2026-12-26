/**
 * PR #26 Database, Schema, Migration, ESLint, and Prisma Lifecycle Contract Tests
 */

import fs from 'fs';
import path from 'path';

const THUMPIKS_ROOT = path.resolve(__dirname, '../..');
const SCHEMA_PATH = path.join(THUMPIKS_ROOT, 'prisma', 'schema.prisma');
const MIGRATIONS_DIR = path.join(THUMPIKS_ROOT, 'prisma', 'migrations');

function readModelBlock(schema: string, modelName: string): string {
  const regex = new RegExp(`model\\s+${modelName}\\s+\\{([\\s\\S]*?)\\n\\}`);
  const match = schema.match(regex);
  if (!match?.[1]) {
    throw new Error(`Model ${modelName} not found in schema.prisma`);
  }
  return match[1];
}

function stripSqlComments(sql: string): string {
  return sql
    .split(/\r?\n/)
    .filter(line => !line.trim().startsWith('--'))
    .join('\n')
    .trim();
}

describe('PR #26 DB schema contracts', () => {
  const schema = fs.readFileSync(SCHEMA_PATH, 'utf8');

  it('adds descending (projectId, createdAt) index on Thumbnail while keeping existing indexes', () => {
    const thumbnailBlock = readModelBlock(schema, 'Thumbnail');

    expect(thumbnailBlock).toContain('@@index([storagePublicId])');
    expect(thumbnailBlock).toContain('@@index([deletedAt])');
    expect(thumbnailBlock).toContain('@@index([userId, deletedAt, createdAt])');
    expect(thumbnailBlock).toMatch(
      /@@index\(\[\s*projectId\s*,\s*createdAt\s*\(\s*sort:\s*Desc\s*\)\s*\]\)/
    );
  });

  it('adds (userId, sharedAt) and (thumbnailId) indexes on SocialShare', () => {
    const socialShareBlock = readModelBlock(schema, 'SocialShare');

    expect(socialShareBlock).toMatch(
      /@@index\(\[\s*userId\s*,\s*sharedAt\s*\]\)/
    );
    expect(socialShareBlock).toMatch(/@@index\(\[\s*thumbnailId\s*\]\)/);
  });

  it('retains emailVerified on User for zero-downtime expand-and-contract', () => {
    const userBlock = readModelBlock(schema, 'User');

    expect(userBlock).toMatch(/\bisVerified\s+Boolean\b/);
    expect(userBlock).toMatch(/\bemailVerified\s+Boolean\b/);
  });
});

describe('PR #26 SQL migration contracts', () => {
  const concurrentIndexMigrations = [
    {
      dir: '20261226_pr26_idx_thumbnail_project_created',
      indexName: 'Thumbnail_projectId_createdAt_idx',
      tableAndCols:
        /ON\s+"Thumbnail"\s*\(\s*"projectId"\s*,\s*"createdAt"\s+DESC\s*\)/i,
    },
    {
      dir: '20261226_pr26_idx_social_share_user_shared',
      indexName: 'SocialShare_userId_sharedAt_idx',
      tableAndCols: /ON\s+"SocialShare"\s*\(\s*"userId"\s*,\s*"sharedAt"\s*\)/i,
    },
    {
      dir: '20261226_pr26_idx_social_share_thumbnail',
      indexName: 'SocialShare_thumbnailId_idx',
      tableAndCols: /ON\s+"SocialShare"\s*\(\s*"thumbnailId"\s*\)/i,
    },
  ];

  it.each(concurrentIndexMigrations)(
    '$dir is a single-statement CREATE INDEX CONCURRENTLY migration without transaction wrappers',
    ({ dir, indexName, tableAndCols }) => {
      const migrationPath = path.join(MIGRATIONS_DIR, dir, 'migration.sql');
      expect(fs.existsSync(migrationPath)).toBe(true);

      const rawSql = fs.readFileSync(migrationPath, 'utf8');
      const sql = stripSqlComments(rawSql);

      expect(sql).toMatch(
        new RegExp(
          `CREATE\\s+INDEX\\s+CONCURRENTLY\\s+IF\\s+NOT\\s+EXISTS\\s+"${indexName}"`,
          'i'
        )
      );
      expect(sql).toMatch(tableAndCols);
      expect(sql).not.toMatch(/\bSET\s+LOCAL\b/i);
      expect(sql).not.toMatch(/\bBEGIN\b/i);

      const nonEmptyStatements = sql
        .split(';')
        .map(s => s.trim())
        .filter(Boolean);
      expect(nonEmptyStatements).toHaveLength(1);
    }
  );

  it('20261226_pr26_sync_user_is_verified performs idempotent bidirectional sync with lock_timeout and no DROP COLUMN', () => {
    const migrationPath = path.join(
      MIGRATIONS_DIR,
      '20261226_pr26_sync_user_is_verified',
      'migration.sql'
    );
    expect(fs.existsSync(migrationPath)).toBe(true);

    const rawSql = fs.readFileSync(migrationPath, 'utf8');
    const sql = stripSqlComments(rawSql);

    expect(sql).toMatch(/SET\s+LOCAL\s+lock_timeout\s*=\s*'5s'/i);
    expect(sql).toMatch(/isVerified/i);
    expect(sql).toMatch(/emailVerified/i);
    expect(sql).not.toMatch(/\bDROP\s+COLUMN\b/i);
  });
});

describe('PR #26 Prisma singleton & ESLint guardrail contracts', () => {
  it('composition-layout.service.ts uses getPrisma() and does not instantiate new PrismaClient()', () => {
    const servicePath = path.join(
      THUMPIKS_ROOT,
      'src',
      'modules',
      'composition-layout',
      'composition-layout.service.ts'
    );
    const content = fs.readFileSync(servicePath, 'utf8');

    expect(content).not.toContain('new PrismaClient(');
    expect(content).toContain('getPrisma()');
  });

  it('.eslintrc.js includes no-restricted-syntax blocking direct PrismaClient instantiation', () => {
    const eslintPath = path.join(THUMPIKS_ROOT, '.eslintrc.js');
    const content = fs.readFileSync(eslintPath, 'utf8');

    expect(content).toContain('no-restricted-syntax');
    expect(content).toContain('PrismaClient');
  });
});

describe('PR #26 disconnectPrisma(timeoutMs) contract', () => {
  it('resolves promptly when $disconnect() never resolves and is idempotent on repeat calls', async () => {
    const neverResolvingDisconnect = jest.fn(
      () => new Promise<void>(() => undefined)
    );

    let prismaFactory!: typeof import('../utils/prisma-factory');
    jest.isolateModules(() => {
      jest.doMock('@prisma/client', () => ({
        PrismaClient: jest.fn(() => ({
          $disconnect: neverResolvingDisconnect,
          $queryRaw: jest.fn(),
        })),
      }));
      jest.doMock('../utils/logger', () => ({
        logger: {
          info: jest.fn(),
          warn: jest.fn(),
          error: jest.fn(),
        },
      }));
      prismaFactory = require('../utils/prisma-factory');
    });

    // Initialize singleton instance
    prismaFactory.getPrisma();

    const startedAt = Date.now();
    const outcome = await Promise.race([
      prismaFactory.disconnectPrisma(50).then(() => 'RESOLVED'),
      new Promise<string>(resolve => setTimeout(() => resolve('HUNG'), 250)),
    ]);
    const elapsedMs = Date.now() - startedAt;

    expect(outcome).toBe('RESOLVED');
    expect(elapsedMs).toBeLessThan(250);
    expect(neverResolvingDisconnect).toHaveBeenCalledTimes(1);

    // Calling twice must be safe/idempotent and resolve immediately
    const secondOutcome = await Promise.race([
      prismaFactory.disconnectPrisma(50).then(() => 'RESOLVED'),
      new Promise<string>(resolve => setTimeout(() => resolve('HUNG'), 100)),
    ]);
    expect(secondOutcome).toBe('RESOLVED');
    expect(neverResolvingDisconnect).toHaveBeenCalledTimes(1);
  });

  it('does not add duplicate beforeExit listeners across repeated getPrisma()/disconnectPrisma() cycles', async () => {
    let prismaFactory!: typeof import('../utils/prisma-factory');
    jest.isolateModules(() => {
      jest.doMock('@prisma/client', () => ({
        PrismaClient: jest.fn(() => ({
          $disconnect: jest.fn().mockResolvedValue(undefined),
          $queryRaw: jest.fn(),
        })),
      }));
      jest.doMock('../utils/logger', () => ({
        logger: {
          info: jest.fn(),
          warn: jest.fn(),
          error: jest.fn(),
        },
      }));
      prismaFactory = require('../utils/prisma-factory');
    });

    const baselineCount = process.listenerCount('beforeExit');

    for (let i = 0; i < 5; i++) {
      prismaFactory.getPrisma();
      await prismaFactory.disconnectPrisma(50);
    }

    const afterCount = process.listenerCount('beforeExit');
    expect(afterCount - baselineCount).toBeLessThanOrEqual(1);
  });

  it('does not return the disconnecting instance when getPrisma() is called while $disconnect() is in flight', async () => {
    let releaseDisconnect!: () => void;
    let instanceCounter = 0;
    const MockPrismaClient = jest.fn(() => {
      const id = ++instanceCounter;
      return {
        __id: id,
        $disconnect: jest.fn(
          () =>
            new Promise<void>(resolve => {
              if (id === 1) {
                releaseDisconnect = resolve;
              } else {
                resolve();
              }
            })
        ),
        $queryRaw: jest.fn(),
      };
    });

    let prismaFactory!: typeof import('../utils/prisma-factory');
    jest.isolateModules(() => {
      jest.doMock('@prisma/client', () => ({
        PrismaClient: MockPrismaClient,
      }));
      jest.doMock('../utils/logger', () => ({
        logger: {
          info: jest.fn(),
          warn: jest.fn(),
          error: jest.fn(),
        },
      }));
      prismaFactory = require('../utils/prisma-factory');
    });

    const firstInstance = prismaFactory.getPrisma();
    const disconnectPromise = prismaFactory.disconnectPrisma(500);

    // Call getPrisma() while $disconnect() on firstInstance is still in flight
    const secondInstance = prismaFactory.getPrisma();
    expect(secondInstance).not.toBe(firstInstance);

    releaseDisconnect?.();
    await disconnectPromise;
    await prismaFactory.disconnectPrisma(50);
  });
});
