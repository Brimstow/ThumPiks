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
const RETENTION_INTERVAL_MS = 24 * 60 * 60 * 1000;
const SUMMARY_SCAN_LIMIT = 5000;

let retentionTimer: NodeJS.Timeout | null = null;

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
    } else {
      logger.warn('Client telemetry tool/hydration event recorded', meta);
    }
  }

  return { accepted: rows.length };
}

export async function getTelemetrySummary(
  query: TelemetrySummaryQuery
): Promise<TelemetrySummaryResponse> {
  const prisma = getPrisma();
  const since = new Date(Date.now() - query.windowHours * 3_600_000);

  const rows = await prisma.clientTelemetryEvent.findMany({
    where: { createdAt: { gte: since } },
    select: {
      fingerprint: true,
      kind: true,
      action: true,
      httpStatus: true,
      message: true,
      sessionId: true,
      userId: true,
      buildSha: true,
      createdAt: true,
    },
    orderBy: { createdAt: 'desc' },
    take: SUMMARY_SCAN_LIMIT,
  });

  const totals = {
    reactCrashes: 0,
    windowErrors: 0,
    unhandledRejections: 0,
    toolErrors: 0,
    hydrationAnomalies: 0,
    distinctSessions: 0,
    distinctUsers: 0,
  };
  const globalSessions = new Set<string>();
  const globalUsers = new Set<string>();

  const fpMap = new Map<
    string,
    {
      fingerprint: string;
      kind: string;
      action: string | null;
      sampleMessage: string;
      count: number;
      sessions: Set<string>;
      users: Set<string>;
      firstSeenAt: Date;
      lastSeenAt: Date;
      latestBuildSha: string | null;
    }
  >();

  const toolMap = new Map<
    string,
    {
      action: string;
      errorCount: number;
      sessions: Set<string>;
      statuses: Set<number>;
    }
  >();

  for (const row of rows) {
    switch (row.kind) {
      case 'react_crash':
        totals.reactCrashes += 1;
        break;
      case 'window_error':
        totals.windowErrors += 1;
        break;
      case 'unhandled_rejection':
        totals.unhandledRejections += 1;
        break;
      case 'tool_error':
        totals.toolErrors += 1;
        break;
      case 'hydration_anomaly':
        totals.hydrationAnomalies += 1;
        break;
    }

    if (row.sessionId) globalSessions.add(row.sessionId);
    if (row.userId) globalUsers.add(row.userId);

    const existingFp = fpMap.get(row.fingerprint);
    if (!existingFp) {
      fpMap.set(row.fingerprint, {
        fingerprint: row.fingerprint,
        kind: row.kind,
        action: row.action,
        sampleMessage: redactTelemetryString(row.message, 240),
        count: 1,
        sessions: new Set(row.sessionId ? [row.sessionId] : []),
        users: new Set(row.userId ? [row.userId] : []),
        firstSeenAt: row.createdAt,
        lastSeenAt: row.createdAt,
        latestBuildSha: row.buildSha,
      });
    } else {
      existingFp.count += 1;
      if (row.sessionId) existingFp.sessions.add(row.sessionId);
      if (row.userId) existingFp.users.add(row.userId);
      if (row.createdAt < existingFp.firstSeenAt)
        existingFp.firstSeenAt = row.createdAt;
      if (row.createdAt > existingFp.lastSeenAt) {
        existingFp.lastSeenAt = row.createdAt;
        existingFp.latestBuildSha = row.buildSha;
      }
    }

    if (row.kind === 'tool_error') {
      const actionKey = row.action || 'unknown';
      const existingTool = toolMap.get(actionKey);
      if (!existingTool) {
        toolMap.set(actionKey, {
          action: actionKey,
          errorCount: 1,
          sessions: new Set(row.sessionId ? [row.sessionId] : []),
          statuses: new Set(
            typeof row.httpStatus === 'number' ? [row.httpStatus] : []
          ),
        });
      } else {
        existingTool.errorCount += 1;
        if (row.sessionId) existingTool.sessions.add(row.sessionId);
        if (typeof row.httpStatus === 'number')
          existingTool.statuses.add(row.httpStatus);
      }
    }
  }

  totals.distinctSessions = globalSessions.size;
  totals.distinctUsers = globalUsers.size;

  const topFingerprints: TopFingerprintSummary[] = Array.from(fpMap.values())
    .sort(
      (a, b) =>
        b.count - a.count || b.lastSeenAt.getTime() - a.lastSeenAt.getTime()
    )
    .slice(0, query.limit)
    .map(item => ({
      fingerprint: item.fingerprint,
      kind: item.kind,
      action: item.action,
      sampleMessage: item.sampleMessage,
      count: item.count,
      affectedSessions: item.sessions.size,
      affectedUsers: item.users.size,
      firstSeenAt: item.firstSeenAt.toISOString(),
      lastSeenAt: item.lastSeenAt.toISOString(),
      latestBuildSha: item.latestBuildSha,
    }));

  const toolErrorRates: ToolErrorRateSummary[] = Array.from(toolMap.values())
    .sort((a, b) => b.errorCount - a.errorCount)
    .map(item => ({
      action: item.action,
      errorCount: item.errorCount,
      distinctSessions: item.sessions.size,
      sampleHttpStatuses: Array.from(item.statuses)
        .sort((a, b) => a - b)
        .slice(0, 8),
    }));

  return {
    windowHours: query.windowHours,
    generatedAt: new Date().toISOString(),
    totals,
    topFingerprints,
    toolErrorRates,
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
  batchSize: number = 1000
): Promise<number> {
  const prisma = getPrisma();
  const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);

  const expired = await prisma.clientTelemetryEvent.findMany({
    where: { createdAt: { lt: cutoff } },
    select: { id: true },
    take: batchSize,
    orderBy: { createdAt: 'asc' },
  });

  if (expired.length === 0) {
    return 0;
  }

  const result = await prisma.clientTelemetryEvent.deleteMany({
    where: { id: { in: expired.map(row => row.id) } },
  });

  return result.count;
}

export function startTelemetryRetentionScheduler(): void {
  if (
    retentionTimer ||
    process.env.NODE_ENV === 'test' ||
    Boolean(process.env.JEST_WORKER_ID)
  ) {
    return;
  }

  retentionTimer = setInterval(() => {
    void pruneExpiredTelemetryEvents().catch(err => {
      logger.warn('Client telemetry retention prune failed', {
        category: 'client-telemetry',
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }, RETENTION_INTERVAL_MS);
  retentionTimer.unref?.();
}

export function stopTelemetryRetentionScheduler(): void {
  if (retentionTimer) {
    clearInterval(retentionTimer);
    retentionTimer = null;
  }
}
