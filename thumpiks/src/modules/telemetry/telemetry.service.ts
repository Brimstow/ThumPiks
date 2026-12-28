import type { Prisma } from '@prisma/client';
import { getPrisma } from '../../utils/prisma-factory';
import { logger } from '../../utils/logger';
import {
  MAX_MESSAGE_LEN,
  computeEventFingerprint,
  normalizeStackSummary,
  redactTelemetryString,
  sanitizeBreadcrumbs,
  sanitizeStateSnapshot,
} from './telemetry-redactor.util';
import type {
  AdminTelemetryQuery,
  ClientTelemetryEventInput,
  TelemetrySummaryQuery,
} from './telemetry.schema';

const DEFAULT_RETENTION_DAYS = 30;
const RETENTION_INTERVAL_MS = 6 * 60 * 60 * 1000;
const RETENTION_STARTUP_DELAY_MS = 60 * 1000;

let retentionTimer: NodeJS.Timeout | null = null;
let retentionStartupTimer: NodeJS.Timeout | null = null;

export interface TopFingerprintSummary {
  fingerprint: string;
  kind: string;
  action: string | null;
  sampleMessage: string;
  count: number;
  affectedSessions: number;
  affectedUsers: number;
  firstSeenAt: string;
  lastSeenAt: string;
  latestBuildSha: string | null;
}

export interface ToolErrorRateSummary {
  action: string;
  errorCount: number;
  distinctSessions: number;
  sampleHttpStatuses: number[];
}

export interface TelemetrySummaryResponse {
  windowHours: number;
  generatedAt: string;
  totals: {
    reactCrashes: number;
    windowErrors: number;
    unhandledRejections: number;
    toolErrors: number;
    hydrationAnomalies: number;
    distinctSessions: number;
    distinctUsers: number;
  };
  topFingerprints: TopFingerprintSummary[];
  topCrashFingerprints: TopFingerprintSummary[];
  toolErrorRates: ToolErrorRateSummary[];
}

export async function ingestClientEvents(
  events: ClientTelemetryEventInput[],
  context: { userId: string | null; userAgent?: string | null }
): Promise<{ accepted: number }> {
  const prisma = getPrisma();
  const safeUserAgent = context.userAgent
    ? redactTelemetryString(context.userAgent, 200)
    : null;

  const fingerprintLogBuckets = new Map<
    string,
    {
      fingerprint: string;
      kind: string;
      action: string | null;
      httpStatus: number | null;
      count: number;
      documentId: string | null;
      buildSha: string | null;
      message: string;
    }
  >();

  const rows: Prisma.ClientTelemetryEventCreateManyInput[] = events.map(evt => {
    const message = redactTelemetryString(evt.message, MAX_MESSAGE_LEN);
    const stackSummary = normalizeStackSummary(evt.stack);
    const action = evt.action ? redactTelemetryString(evt.action, 64) : null;
    const fingerprint = computeEventFingerprint({
      kind: evt.kind,
      action,
      message,
      stackSummary,
    });
    const documentId = evt.documentId
      ? redactTelemetryString(evt.documentId, 128)
      : null;
    const buildSha = evt.buildSha
      ? redactTelemetryString(evt.buildSha, 64)
      : null;
    const breadcrumbs = sanitizeBreadcrumbs(evt.breadcrumbs);
    const stateSnapshot = sanitizeStateSnapshot(evt.stateSnapshot);

    const existing = fingerprintLogBuckets.get(fingerprint);
    if (existing) {
      existing.count += 1;
    } else {
      fingerprintLogBuckets.set(fingerprint, {
        fingerprint,
        kind: evt.kind,
        action,
        httpStatus: evt.httpStatus ?? null,
        count: 1,
        documentId,
        buildSha,
        message: redactTelemetryString(message, 240),
      });
    }

    return {
      fingerprint,
      kind: evt.kind,
      severity: evt.severity,
      action,
      httpStatus: evt.httpStatus ?? null,
      message,
      stackSummary,
      ...(breadcrumbs
        ? { breadcrumbs: breadcrumbs as unknown as Prisma.InputJsonValue }
        : {}),
      ...(stateSnapshot
        ? { stateSnapshot: stateSnapshot as Prisma.InputJsonValue }
        : {}),
      userId: context.userId,
      sessionId: evt.sessionId
        ? redactTelemetryString(evt.sessionId, 64)
        : null,
      documentId,
      route: evt.route ? redactTelemetryString(evt.route, 256) : null,
      buildSha,
      userAgent: safeUserAgent,
    };
  });

  await prisma.clientTelemetryEvent.createMany({ data: rows });

  for (const bucket of fingerprintLogBuckets.values()) {
    const meta = {
      category: 'client-telemetry',
      fingerprint: bucket.fingerprint,
      kind: bucket.kind,
      action: bucket.action,
      httpStatus: bucket.httpStatus,
      count: bucket.count,
      documentId: bucket.documentId,
      buildSha: bucket.buildSha,
      sampleMessage: bucket.message,
    };
    if (
      bucket.kind === 'react_crash' ||
      bucket.kind === 'window_error' ||
      bucket.kind === 'unhandled_rejection'
    ) {
      logger.error('Client telemetry crash/error recorded', undefined, meta);
    } else if (bucket.kind === 'layout_switched') {
      logger.info('Client telemetry UX event recorded', meta);
    } else {
      logger.warn('Client telemetry tool/hydration event recorded', meta);
    }
  }

  return { accepted: rows.length };
}

interface TotalsRow {
  reactCrashes: number | bigint;
  windowErrors: number | bigint;
  unhandledRejections: number | bigint;
  toolErrors: number | bigint;
  hydrationAnomalies: number | bigint;
  distinctSessions: number | bigint;
  distinctUsers: number | bigint;
}

interface FingerprintRow {
  fingerprint: string;
  kind: string;
  action: string | null;
  sampleMessage: string;
  count: number | bigint;
  affectedSessions: number | bigint;
  affectedUsers: number | bigint;
  firstSeenAt: Date | string;
  lastSeenAt: Date | string;
  latestBuildSha: string | null;
}

interface ToolErrorRow {
  action: string;
  errorCount: number | bigint;
  distinctSessions: number | bigint;
  sampleHttpStatuses: number[] | null;
}

function mapFingerprintRow(row: FingerprintRow): TopFingerprintSummary {
  return {
    fingerprint: row.fingerprint,
    kind: row.kind,
    action: row.action,
    sampleMessage: redactTelemetryString(row.sampleMessage, 240),
    count: Number(row.count),
    affectedSessions: Number(row.affectedSessions),
    affectedUsers: Number(row.affectedUsers),
    firstSeenAt:
      row.firstSeenAt instanceof Date
        ? row.firstSeenAt.toISOString()
        : String(row.firstSeenAt),
    lastSeenAt:
      row.lastSeenAt instanceof Date
        ? row.lastSeenAt.toISOString()
        : String(row.lastSeenAt),
    latestBuildSha: row.latestBuildSha,
  };
}

export async function getTelemetrySummary(
  query: TelemetrySummaryQuery
): Promise<TelemetrySummaryResponse> {
  const prisma = getPrisma();
  const since = new Date(Date.now() - query.windowHours * 3_600_000);
  const crashLimit = Math.max(query.limit, 50);

  const [totalsRows, topFpRows, crashFpRows, toolRows] = await Promise.all([
    prisma.$queryRaw<TotalsRow[]>`
      SELECT
        COUNT(*) FILTER (WHERE "kind" = 'react_crash')::int AS "reactCrashes",
        COUNT(*) FILTER (WHERE "kind" = 'window_error')::int AS "windowErrors",
        COUNT(*) FILTER (WHERE "kind" = 'unhandled_rejection')::int AS "unhandledRejections",
        COUNT(*) FILTER (WHERE "kind" = 'tool_error')::int AS "toolErrors",
        COUNT(*) FILTER (WHERE "kind" = 'hydration_anomaly')::int AS "hydrationAnomalies",
        COUNT(DISTINCT "sessionId")::int AS "distinctSessions",
        COUNT(DISTINCT "userId")::int AS "distinctUsers"
      FROM "ClientTelemetryEvent"
      WHERE "createdAt" >= ${since}
    `,
    prisma.$queryRaw<FingerprintRow[]>`
      SELECT
        "fingerprint",
        (ARRAY_AGG("kind" ORDER BY "createdAt" DESC))[1] AS "kind",
        (ARRAY_AGG("action" ORDER BY "createdAt" DESC))[1] AS "action",
        (ARRAY_AGG("message" ORDER BY "createdAt" DESC))[1] AS "sampleMessage",
        COUNT(*)::int AS "count",
        COUNT(DISTINCT "sessionId")::int AS "affectedSessions",
        COUNT(DISTINCT "userId")::int AS "affectedUsers",
        MIN("createdAt") AS "firstSeenAt",
        MAX("createdAt") AS "lastSeenAt",
        (ARRAY_AGG("buildSha" ORDER BY "createdAt" DESC))[1] AS "latestBuildSha"
      FROM "ClientTelemetryEvent"
      WHERE "createdAt" >= ${since} AND "kind" <> 'layout_switched'
      GROUP BY "fingerprint"
      ORDER BY COUNT(*) DESC, MAX("createdAt") DESC
      LIMIT ${query.limit}
    `,
    prisma.$queryRaw<FingerprintRow[]>`
      SELECT
        "fingerprint",
        (ARRAY_AGG("kind" ORDER BY "createdAt" DESC))[1] AS "kind",
        (ARRAY_AGG("action" ORDER BY "createdAt" DESC))[1] AS "action",
        (ARRAY_AGG("message" ORDER BY "createdAt" DESC))[1] AS "sampleMessage",
        COUNT(*)::int AS "count",
        COUNT(DISTINCT "sessionId")::int AS "affectedSessions",
        COUNT(DISTINCT "userId")::int AS "affectedUsers",
        MIN("createdAt") AS "firstSeenAt",
        MAX("createdAt") AS "lastSeenAt",
        (ARRAY_AGG("buildSha" ORDER BY "createdAt" DESC))[1] AS "latestBuildSha"
      FROM "ClientTelemetryEvent"
      WHERE "createdAt" >= ${since} AND "kind" = 'react_crash'
      GROUP BY "fingerprint"
      ORDER BY COUNT(*) DESC, MAX("createdAt") DESC
      LIMIT ${crashLimit}
    `,
    prisma.$queryRaw<ToolErrorRow[]>`
      SELECT
        COALESCE("action", 'unknown') AS "action",
        COUNT(*)::int AS "errorCount",
        COUNT(DISTINCT "sessionId")::int AS "distinctSessions",
        (ARRAY_AGG(DISTINCT "httpStatus" ORDER BY "httpStatus") FILTER (WHERE "httpStatus" IS NOT NULL))[1:8] AS "sampleHttpStatuses"
      FROM "ClientTelemetryEvent"
      WHERE "createdAt" >= ${since}
        AND "kind" = 'tool_error'
        AND ("httpStatus" IS NULL OR "httpStatus" NOT IN (400, 401, 402, 422))
      GROUP BY COALESCE("action", 'unknown')
      ORDER BY COUNT(*) DESC
    `,
  ]);

  const rawTotals = totalsRows[0];
  return {
    windowHours: query.windowHours,
    generatedAt: new Date().toISOString(),
    totals: {
      reactCrashes: Number(rawTotals?.reactCrashes ?? 0),
      windowErrors: Number(rawTotals?.windowErrors ?? 0),
      unhandledRejections: Number(rawTotals?.unhandledRejections ?? 0),
      toolErrors: Number(rawTotals?.toolErrors ?? 0),
      hydrationAnomalies: Number(rawTotals?.hydrationAnomalies ?? 0),
      distinctSessions: Number(rawTotals?.distinctSessions ?? 0),
      distinctUsers: Number(rawTotals?.distinctUsers ?? 0),
    },
    topFingerprints: topFpRows.map(mapFingerprintRow),
    topCrashFingerprints: crashFpRows.map(mapFingerprintRow),
    toolErrorRates: toolRows.map(row => ({
      action: row.action,
      errorCount: Number(row.errorCount),
      distinctSessions: Number(row.distinctSessions),
      sampleHttpStatuses: Array.isArray(row.sampleHttpStatuses)
        ? row.sampleHttpStatuses.map(Number).slice(0, 8)
        : [],
    })),
  };
}

export async function getAdminClientTelemetry(query: AdminTelemetryQuery) {
  const prisma = getPrisma();
  const since = new Date(Date.now() - query.windowHours * 3_600_000);
  const where: Prisma.ClientTelemetryEventWhereInput = {
    createdAt: { gte: since },
    ...(query.fingerprint ? { fingerprint: query.fingerprint } : {}),
    ...(query.kind ? { kind: query.kind } : {}),
    ...(query.action ? { action: query.action } : {}),
  };

  const skip = (query.page - 1) * query.pageSize;
  const [summary, total, events] = await Promise.all([
    getTelemetrySummary({ windowHours: query.windowHours, limit: query.limit }),
    prisma.clientTelemetryEvent.count({ where }),
    prisma.clientTelemetryEvent.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip,
      take: query.pageSize,
    }),
  ]);

  return {
    summary,
    events: events.map(e => ({
      ...e,
      message: redactTelemetryString(e.message, MAX_MESSAGE_LEN),
    })),
    total,
    page: query.page,
    pageSize: query.pageSize,
  };
}

export async function pruneExpiredTelemetryEvents(
  retentionDays: number = DEFAULT_RETENTION_DAYS,
  batchSize: number = 1000,
  maxBatches: number = 20
): Promise<number> {
  const prisma = getPrisma();
  const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);
  let totalDeleted = 0;

  for (let batch = 0; batch < maxBatches; batch += 1) {
    const expired = await prisma.clientTelemetryEvent.findMany({
      where: { createdAt: { lt: cutoff } },
      select: { id: true },
      take: batchSize,
      orderBy: { createdAt: 'asc' },
    });

    if (expired.length === 0) {
      break;
    }

    const result = await prisma.clientTelemetryEvent.deleteMany({
      where: { id: { in: expired.map(row => row.id) } },
    });
    totalDeleted += result.count;

    if (expired.length < batchSize) {
      break;
    }
  }

  return totalDeleted;
}

export function startTelemetryRetentionScheduler(): void {
  if (
    retentionTimer ||
    process.env.NODE_ENV === 'test' ||
    Boolean(process.env.JEST_WORKER_ID)
  ) {
    return;
  }

  const runPrune = () => {
    void pruneExpiredTelemetryEvents().catch(err => {
      logger.warn('Client telemetry retention prune failed', {
        category: 'client-telemetry',
        error: err instanceof Error ? err.message : String(err),
      });
    });
  };

  // Run shortly after startup so frequently redeployed services still prune
  retentionStartupTimer = setTimeout(runPrune, RETENTION_STARTUP_DELAY_MS);
  retentionStartupTimer.unref?.();

  retentionTimer = setInterval(runPrune, RETENTION_INTERVAL_MS);
  retentionTimer.unref?.();
}

export function stopTelemetryRetentionScheduler(): void {
  if (retentionStartupTimer) {
    clearTimeout(retentionStartupTimer);
    retentionStartupTimer = null;
  }
  if (retentionTimer) {
    clearInterval(retentionTimer);
    retentionTimer = null;
  }
}
