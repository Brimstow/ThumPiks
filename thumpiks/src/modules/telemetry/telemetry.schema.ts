import { z } from 'zod';

export const TELEMETRY_KINDS = [
  'react_crash',
  'window_error',
  'unhandled_rejection',
  'tool_error',
  'hydration_anomaly',
  'layout_switched',
] as const;

export const TELEMETRY_SEVERITIES = ['error', 'warn', 'info'] as const;

const ACTION_RE = /^[a-zA-Z0-9._:-]{1,64}$/;
const HEX16_RE = /^[0-9a-f]{16}$/;

const breadcrumbMetaValueSchema = z.union([
  z.string().max(240),
  z.number().finite(),
  z.boolean(),
]);

export const breadcrumbSchema = z
  .object({
    ts: z.number().finite().nonnegative(),
    kind: z.string().min(1).max(32),
    action: z.string().min(1).max(64),
    status: z.number().int().min(100).max(599).optional(),
    durationMs: z.number().finite().nonnegative().optional(),
    meta: z.record(z.string().max(32), breadcrumbMetaValueSchema).optional(),
  })
  .strict();

export const stateSnapshotSchema = z
  .object({
    documentId: z.string().max(128).nullable().optional(),
    layerCount: z.number().int().min(0).max(10_000).optional(),
    layerTypes: z
      .record(z.string().max(32), z.number().int().min(0).max(10_000))
      .optional(),
    selectedCount: z.number().int().min(0).max(10_000).optional(),
    zoom: z.number().finite().min(0).max(100).optional(),
    canvasWidth: z.number().finite().min(0).max(20_000).optional(),
    canvasHeight: z.number().finite().min(0).max(20_000).optional(),
    isModified: z.boolean().optional(),
    activeTool: z.string().max(64).optional(),
    editorMode: z.enum(['simple', 'pro']).optional(),
    railMode: z.enum(['adaptive', 'classic']).optional(),
    chatMode: z.enum(['floating', 'docked']).optional(),
    viewportW: z.number().int().min(0).max(20_000).optional(),
    viewportH: z.number().int().min(0).max(20_000).optional(),
    buildSha: z.string().max(64).nullable().optional(),
  })
  .strict();

export const clientTelemetryEventSchema = z
  .object({
    kind: z.enum(TELEMETRY_KINDS),
    severity: z.enum(TELEMETRY_SEVERITIES).default('error'),
    action: z.string().regex(ACTION_RE).optional(),
    httpStatus: z.number().int().min(100).max(599).optional(),
    message: z.string().min(1).max(2000),
    stack: z.string().max(8000).optional(),
    breadcrumbs: z.array(breadcrumbSchema).max(25).optional(),
    stateSnapshot: stateSnapshotSchema.optional(),
    sessionId: z.string().min(1).max(64).optional(),
    documentId: z.string().max(128).optional(),
    route: z.string().max(256).optional(),
    buildSha: z.string().max(64).optional(),
  })
  .strict();

export const clientTelemetryBatchSchema = z
  .object({
    events: z.array(clientTelemetryEventSchema).min(1).max(10),
  })
  .strict();

export const telemetrySummaryQuerySchema = z.object({
  windowHours: z.coerce.number().int().min(1).max(168).default(24),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

export const adminTelemetryQuerySchema = telemetrySummaryQuerySchema.extend({
  fingerprint: z.string().regex(HEX16_RE).optional(),
  kind: z.enum(TELEMETRY_KINDS).optional(),
  action: z.string().regex(ACTION_RE).optional(),
  page: z.coerce.number().int().min(1).max(100).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

export type ClientTelemetryEventInput = z.infer<
  typeof clientTelemetryEventSchema
>;
export type TelemetrySummaryQuery = z.infer<typeof telemetrySummaryQuerySchema>;
export type AdminTelemetryQuery = z.infer<typeof adminTelemetryQuerySchema>;
