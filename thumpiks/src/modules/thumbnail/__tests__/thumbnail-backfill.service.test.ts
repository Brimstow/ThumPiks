// ── Mocks (hoisted) ─────────────────────────────────────────────────

jest.mock('../../../utils/logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

import fs from 'fs';
import path from 'path';
import {
  THUMBNAIL_DISPLAY_IMAGE_BACKFILL_LOCK_KEY,
  backfillThumbnailDisplayImageUrls,
  type BackfillPgClient,
} from '../thumbnail-backfill.service';

interface RecordedQuery {
  text: string;
  values?: unknown[];
}

function createFakeClient(
  handler: (
    text: string,
    values?: unknown[]
  ) => Promise<{ rows: unknown[] }> | { rows: unknown[] }
) {
  const queries: RecordedQuery[] = [];
  const connect = jest.fn(async () => undefined);
  const end = jest.fn(async () => undefined);
  const query = jest.fn(
    async (text: string, values?: unknown[]): Promise<{ rows: unknown[] }> => {
      queries.push(values === undefined ? { text } : { text, values });
      return await handler(text, values);
    }
  );

  const client: BackfillPgClient = {
    connect,
    query: query as BackfillPgClient['query'],
    end,
  };

  return { client, queries, connect, end, query };
}

function stripSqlComments(sql: string): string {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/--.*$/gm, '')
    .trim();
}

function readMigration(folderName: string): string {
  const migrationPath = path.resolve(
    __dirname,
    `../../../../prisma/migrations/${folderName}/migration.sql`
  );
  return fs.readFileSync(migrationPath, 'utf8');
}

describe('backfillThumbnailDisplayImageUrls', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('exits without updating or unlocking on advisory lock contention', async () => {
    const fake = createFakeClient(text => {
      if (text.includes('pg_try_advisory_lock')) {
        return { rows: [{ locked: false }] };
      }
      throw new Error(`Unexpected query: ${text}`);
    });

    const result = await backfillThumbnailDisplayImageUrls({
      clientFactory: () => fake.client,
    });

    expect(result).toEqual({
      acquiredLock: false,
      updatedCount: 0,
      batches: 0,
      aborted: false,
    });
    expect(fake.connect).toHaveBeenCalledTimes(1);
    expect(
      fake.queries.some(q => q.text === 'BEGIN' || q.text.includes('UPDATE'))
    ).toBe(false);
    expect(fake.queries.some(q => q.text.includes('pg_advisory_unlock'))).toBe(
      false
    );
    expect(fake.end).toHaveBeenCalledTimes(1);
  });

  it('performs a fast 0-row no-op, unlocks, and ends client', async () => {
    const fake = createFakeClient(text => {
      if (text.includes('pg_try_advisory_lock')) {
        return { rows: [{ locked: true }] };
      }
      if (text.includes('UPDATE "Thumbnail"')) {
        return { rows: [] };
      }
      return { rows: [] };
    });

    const result = await backfillThumbnailDisplayImageUrls({
      batchSize: 2,
      delayMs: 0,
      clientFactory: () => fake.client,
    });

    expect(result).toEqual({
      acquiredLock: true,
      updatedCount: 0,
      batches: 0,
      aborted: false,
    });
    expect(fake.queries).toEqual(
      expect.arrayContaining([
        {
          text: 'SELECT pg_advisory_unlock(hashtext($1))',
          values: [THUMBNAIL_DISPLAY_IMAGE_BACKFILL_LOCK_KEY],
        },
      ])
    );
    expect(fake.end).toHaveBeenCalledTimes(1);
  });

  it('progresses across multiple keyset batches and runs a straggler pass with per-batch timeouts', async () => {
    const keysetCursors: unknown[] = [];
    let keysetCalls = 0;
    let stragglerCalls = 0;

    const fake = createFakeClient((text, values) => {
      if (text.includes('pg_try_advisory_lock')) {
        return { rows: [{ locked: true }] };
      }
      if (text.includes('WHERE id > $1')) {
        keysetCursors.push(values?.[0]);
        keysetCalls += 1;
        if (keysetCalls === 1) {
          return { rows: [{ id: 'a' }, { id: 'b' }] };
        }
        if (keysetCalls === 2) {
          return { rows: [{ id: 'c' }, { id: 'd' }] };
        }
        return { rows: [] };
      }
      if (text.includes('UPDATE "Thumbnail"')) {
        stragglerCalls += 1;
        return { rows: [{ id: 's1' }] };
      }
      return { rows: [] };
    });

    const result = await backfillThumbnailDisplayImageUrls({
      batchSize: 2,
      delayMs: 0,
      clientFactory: () => fake.client,
    });

    expect(result).toEqual({
      acquiredLock: true,
      updatedCount: 5,
      batches: 3,
      aborted: false,
    });
    expect(keysetCursors).toEqual(['', 'b', 'd']);
    expect(stragglerCalls).toBe(1);

    const txQueries = fake.queries.filter(q =>
      [
        'BEGIN',
        "SET LOCAL lock_timeout = '2s'",
        "SET LOCAL statement_timeout = '30s'",
        'COMMIT',
      ].includes(q.text)
    );
    expect(txQueries).toHaveLength(16);
    for (let i = 0; i < 4; i += 1) {
      expect(txQueries.slice(i * 4, i * 4 + 4).map(q => q.text)).toEqual([
        'BEGIN',
        "SET LOCAL lock_timeout = '2s'",
        "SET LOCAL statement_timeout = '30s'",
        'COMMIT',
      ]);
    }

    expect(fake.queries.some(q => q.text.includes('pg_advisory_unlock'))).toBe(
      true
    );
    expect(fake.end).toHaveBeenCalledTimes(1);
  });

  it('stops cleanly mid-run when AbortSignal fires during a batch', async () => {
    const controller = new AbortController();
    let updateCalls = 0;

    const fake = createFakeClient(text => {
      if (text.includes('pg_try_advisory_lock')) {
        return { rows: [{ locked: true }] };
      }
      if (text.includes('UPDATE "Thumbnail"')) {
        updateCalls += 1;
        controller.abort();
        return { rows: [{ id: 'a' }, { id: 'b' }] };
      }
      return { rows: [] };
    });

    const result = await backfillThumbnailDisplayImageUrls({
      batchSize: 2,
      delayMs: 0,
      signal: controller.signal,
      clientFactory: () => fake.client,
    });

    expect(result).toEqual({
      acquiredLock: true,
      updatedCount: 2,
      batches: 1,
      aborted: true,
    });
    expect(updateCalls).toBe(1);
    expect(fake.queries.some(q => q.text.includes('pg_advisory_unlock'))).toBe(
      true
    );
    expect(fake.end).toHaveBeenCalledTimes(1);
  });

  it('rolls back on batch UPDATE failure, rethrows, unlocks, and ends client', async () => {
    const dbError = new Error('deadlock detected');
    const fake = createFakeClient(text => {
      if (text.includes('pg_try_advisory_lock')) {
        return { rows: [{ locked: true }] };
      }
      if (text.includes('UPDATE "Thumbnail"')) {
        throw dbError;
      }
      return { rows: [] };
    });

    await expect(
      backfillThumbnailDisplayImageUrls({
        batchSize: 2,
        delayMs: 0,
        clientFactory: () => fake.client,
      })
    ).rejects.toThrow('deadlock detected');

    expect(fake.queries.map(q => q.text)).toContain('ROLLBACK');
    expect(fake.queries.some(q => q.text.includes('pg_advisory_unlock'))).toBe(
      true
    );
    expect(fake.end).toHaveBeenCalledTimes(1);
  });
});

describe('PR #25 migration SQL contracts', () => {
  it('keeps fast DDL migration lock-bounded with case-insensitive data URI check and no backfill or index builds', () => {
    const sql = stripSqlComments(
      readMigration('20261225_pr25_display_image_url_and_webhook_claim')
    );

    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain('LOWER(SUBSTR(');
    expect(sql).not.toContain('UPDATE "Thumbnail"');
    expect(sql).not.toContain('CREATE INDEX');
  });

  it.each([
    '20261226_pr25_idx_thumbnail_user_list',
    '20261226_pr25_idx_webhook_lease',
  ])(
    'keeps %s as a single-statement CREATE INDEX CONCURRENTLY migration with no SET statement',
    folderName => {
      const rawSql = readMigration(folderName);
      const stripped = stripSqlComments(rawSql);

      expect(stripped).toContain('CREATE INDEX CONCURRENTLY IF NOT EXISTS');
      expect((stripped.match(/;/g) ?? []).length).toBe(1);
      expect(stripped.endsWith(';')).toBe(true);
      expect(stripped).not.toMatch(/\bSET\s+/i);
    }
  );
});
