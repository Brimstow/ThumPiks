/**
 * Idempotent, advisory-locked, keyset-chunked backfill for
 * `Thumbnail.displayImageUrl`.
 *
 * Uses a dedicated `pg.Client` session so `pg_try_advisory_lock` and
 * `pg_advisory_unlock` always execute on the exact same PostgreSQL session
 * without tying up Prisma's connection pool.
 */

import { Client } from 'pg';
import { logger } from '../../utils/logger';

export const THUMBNAIL_DISPLAY_IMAGE_BACKFILL_LOCK_KEY =
  'backfill_thumbnail_display_image_url';

const DEFAULT_BATCH_SIZE = 250;
const DEFAULT_DELAY_MS = 50;
const MAX_STRAGGLER_PASSES = 10;

export interface BackfillPgClient {
  connect(): Promise<void>;
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[]
  ): Promise<{ rows: T[] }>;
  end(): Promise<void>;
}

export interface BackfillOptions {
  batchSize?: number;
  delayMs?: number;
  signal?: AbortSignal;
  maxStragglerPasses?: number;
  clientFactory?: () => BackfillPgClient;
}

export interface BackfillResult {
  acquiredLock: boolean;
  updatedCount: number;
  batches: number;
  aborted: boolean;
}

const KEYSET_BACKFILL_SQL = `
WITH batch AS (
  SELECT id
  FROM "Thumbnail"
  WHERE id > $1 AND "displayImageUrl" IS NULL
  ORDER BY id
  LIMIT $2
  FOR UPDATE SKIP LOCKED
)
UPDATE "Thumbnail" t
SET "displayImageUrl" = CASE
  WHEN LOWER(SUBSTR(t."imageUrl", 1, 5)) = 'data:'
    THEN '/api/thumbnails/' || t."id" || '/image'
  ELSE t."imageUrl"
END
FROM batch b
WHERE t.id = b.id
RETURNING t.id
`;

const STRAGGLER_BACKFILL_SQL = `
WITH batch AS (
  SELECT id
  FROM "Thumbnail"
  WHERE "displayImageUrl" IS NULL
  ORDER BY id
  LIMIT $1
  FOR UPDATE SKIP LOCKED
)
UPDATE "Thumbnail" t
SET "displayImageUrl" = CASE
  WHEN LOWER(SUBSTR(t."imageUrl", 1, 5)) = 'data:'
    THEN '/api/thumbnails/' || t."id" || '/image'
  ELSE t."imageUrl"
END
FROM batch b
WHERE t.id = b.id
RETURNING t.id
`;

function defaultClientFactory(): BackfillPgClient {
  return new Client({
    connectionString: process.env.DATABASE_URL,
  }) as unknown as BackfillPgClient;
}

function abortableSleep(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (delayMs <= 0 || signal?.aborted) {
    return Promise.resolve();
  }

  return new Promise<void>(resolve => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function runBatchTransaction(
  client: BackfillPgClient,
  sql: string,
  values: unknown[]
): Promise<Array<{ id: string }>> {
  await client.query('BEGIN');
  try {
    await client.query("SET LOCAL lock_timeout = '2s'");
    await client.query("SET LOCAL statement_timeout = '30s'");
    const result = await client.query<{ id: string }>(sql, values);
    await client.query('COMMIT');
    return result.rows;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {
      // Best-effort rollback before surfacing the original error
    });
    throw error;
  }
}

export async function backfillThumbnailDisplayImageUrls(
  options: BackfillOptions = {}
): Promise<BackfillResult> {
  const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
  const delayMs = options.delayMs ?? DEFAULT_DELAY_MS;
  const maxStragglerPasses = options.maxStragglerPasses ?? MAX_STRAGGLER_PASSES;
  const signal = options.signal;
  const client = (options.clientFactory ?? defaultClientFactory)();

  let acquiredLock = false;
  let updatedCount = 0;
  let batches = 0;
  let aborted = Boolean(signal?.aborted);

  if (aborted) {
    return { acquiredLock: false, updatedCount: 0, batches: 0, aborted: true };
  }

  await client.connect();
  try {
    const lockResult = await client.query<{ locked: boolean }>(
      'SELECT pg_try_advisory_lock(hashtext($1)) AS locked',
      [THUMBNAIL_DISPLAY_IMAGE_BACKFILL_LOCK_KEY]
    );
    acquiredLock = Boolean(lockResult.rows[0]?.locked);

    if (!acquiredLock) {
      logger.debug(
        'Skipping thumbnail displayImageUrl backfill; advisory lock held by another worker'
      );
      return {
        acquiredLock: false,
        updatedCount: 0,
        batches: 0,
        aborted: false,
      };
    }

    // 1. Main keyset-paginated pass over NULL displayImageUrl rows
    let lastId = '';
    while (!signal?.aborted) {
      const rows = await runBatchTransaction(client, KEYSET_BACKFILL_SQL, [
        lastId,
        batchSize,
      ]);

      if (rows.length === 0) {
        break;
      }

      updatedCount += rows.length;
      batches += 1;

      const lastRow = rows[rows.length - 1];
      if (lastRow) {
        lastId = String(lastRow.id);
      }

      if (rows.length < batchSize) {
        break;
      }

      await abortableSleep(delayMs, signal);
    }

    // 2. Bounded straggler pass to pick up rows skipped by SKIP LOCKED
    if (!signal?.aborted && updatedCount > 0) {
      let stragglerPass = 0;
      while (!signal?.aborted && stragglerPass < maxStragglerPasses) {
        stragglerPass += 1;
        const rows = await runBatchTransaction(client, STRAGGLER_BACKFILL_SQL, [
          batchSize,
        ]);

        if (rows.length === 0) {
          break;
        }

        updatedCount += rows.length;
        batches += 1;

        if (rows.length < batchSize) {
          break;
        }

        await abortableSleep(delayMs, signal);
      }
    }

    aborted = Boolean(signal?.aborted);

    if (updatedCount > 0) {
      logger.info('Completed thumbnail displayImageUrl backfill', {
        updatedCount,
        batches,
        aborted,
      });
    } else {
      logger.debug('Thumbnail displayImageUrl backfill: no NULL rows found');
    }

    return { acquiredLock, updatedCount, batches, aborted };
  } finally {
    if (acquiredLock) {
      await client
        .query('SELECT pg_advisory_unlock(hashtext($1))', [
          THUMBNAIL_DISPLAY_IMAGE_BACKFILL_LOCK_KEY,
        ])
        .catch(() => {
          // Best-effort unlock; session end releases PostgreSQL advisory locks
        });
    }
    await client.end().catch(() => {
      // Best-effort client cleanup
    });
  }
}
