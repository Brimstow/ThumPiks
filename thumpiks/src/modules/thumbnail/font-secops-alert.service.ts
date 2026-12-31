import crypto from 'crypto';
import { logger } from '../../utils/logger';
import { NotificationRouter } from '../../services/notification-router.service';
import type { FontExploitSignal } from './custom-font-sfnt.util';

const WINDOW_MS = 15 * 60 * 1000;
const COOLDOWN_MS = 15 * 60 * 1000;
const ALERT_DEDUPE_MS = 15 * 60 * 1000;
const MALFORMED_BINARY_THRESHOLD = 5;
const TIMEOUT_THRESHOLD = 2;
const MAX_TRACKED_ENTRIES = 10_000;

// In-memory state assumes single-replica API deployment (`.railway/railway.ts` pins replicas: { "us-west2": 1 }).
// Move these counters/cooldowns to Redis if scaling API replicas > 1.
const malformedTimestampsByUser = new Map<string, number[]>();
const timeoutTimestampsByUser = new Map<string, number[]>();
const cooldownUntilByUser = new Map<string, number>();
const alertDedupeUntilBySig = new Map<string, number>();

function trimMapIfNeeded<K, V>(map: Map<K, V>): void {
  while (map.size >= MAX_TRACKED_ENTRIES) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

function hashValue(input: string): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function recordSlidingThreshold(
  store: Map<string, number[]>,
  userId: string,
  now: number,
  threshold: number
): boolean {
  const prev = store.get(userId) ?? [];
  const recent = prev.filter(ts => now - ts < WINDOW_MS);
  recent.push(now);
  if (!store.has(userId)) {
    trimMapIfNeeded(store);
  }
  store.set(userId, recent);
  return recent.length >= threshold;
}

/**
 * Returns remaining upload cooldown seconds for `userId` (0 if not in cooldown).
 * Cooldowns apply strictly to custom font uploads — never suspend paying accounts.
 */
export function getFontUploadCooldownSeconds(
  userId: string,
  now = Date.now()
): number {
  const until = cooldownUntilByUser.get(userId);
  if (!until) return 0;
  if (until <= now) {
    cooldownUntilByUser.delete(userId);
    return 0;
  }
  return Math.max(1, Math.ceil((until - now) / 1000));
}

export interface FontSecuritySignalEvent {
  userId: string;
  signal: FontExploitSignal;
  fileHashPrefix?: string;
}

/**
 * Records a genuine exploit signal from custom font sanitization/rendering.
 * Benign creator errors (variable font, fsType restriction, > 2 MB, WOFF2)
 * must NOT call this function.
 */
export async function recordFontSecuritySignal(
  event: FontSecuritySignalEvent,
  now = Date.now()
): Promise<void> {
  let effectiveSignal: string = event.signal;

  if (event.signal === 'malformed_binary') {
    if (
      !recordSlidingThreshold(
        malformedTimestampsByUser,
        event.userId,
        now,
        MALFORMED_BINARY_THRESHOLD
      )
    ) {
      return;
    }
    effectiveSignal = 'repeated_malformed_binary';
  } else if (event.signal === 'worker_timeout_sigkill') {
    // Require 2 timeouts within 15 min so one cold-start fork never locks out a paying user
    if (
      !recordSlidingThreshold(
        timeoutTimestampsByUser,
        event.userId,
        now,
        TIMEOUT_THRESHOLD
      )
    ) {
      return;
    }
    effectiveSignal = 'repeated_worker_timeout';
  }

  // Apply temporary 15-minute upload cooldown only (never suspend account)
  const cooldownUntil = now + COOLDOWN_MS;
  if (!cooldownUntilByUser.has(event.userId)) {
    trimMapIfNeeded(cooldownUntilByUser);
  }
  cooldownUntilByUser.set(event.userId, cooldownUntil);

  const userIdHash = hashValue(event.userId).slice(0, 12);
  const safeHashPrefix = event.fileHashPrefix
    ? event.fileHashPrefix.replace(/[^a-f0-9]/gi, '').slice(0, 16)
    : undefined;
  const failureSignature = hashValue(
    `aiops-secops-font:${effectiveSignal}:${userIdHash}`
  ).slice(0, 24);

  const dedupeUntil = alertDedupeUntilBySig.get(failureSignature);
  if (dedupeUntil && dedupeUntil > now) {
    return;
  }

  const cooldownSeconds = Math.ceil(COOLDOWN_MS / 1000);
  const metadata: Record<string, unknown> = {
    category: 'aiops-secops-font',
    signal: effectiveSignal,
    failureSignature,
    userIdHash,
    ...(safeHashPrefix ? { fileHashPrefix: safeHashPrefix } : {}),
    cooldownSeconds,
  };

  logger.warn('[AI-SecOps] Font upload threat signal', metadata);

  try {
    const router = NotificationRouter.getInstance() as NotificationRouter & {
      routeWithResult?: (payload: {
        eventKey: string;
        title: string;
        message: string;
        type: string;
        priority?: string;
        metadata?: Record<string, unknown>;
      }) => Promise<{ enabled: boolean; delivered: number; failed: number }>;
    };
    const payload = {
      eventKey: 'secops.font_threat',
      title: `SecOps Font Threat: ${effectiveSignal}`,
      message: `Custom font upload blocked with exploit signal "${effectiveSignal}" (user hash ${userIdHash}). Temporary ${cooldownSeconds}s upload cooldown applied; account remains active.`,
      type: 'security_alert',
      priority: 'high',
      metadata,
    };

    let delivered = true;
    if (typeof router.routeWithResult === 'function') {
      const outcome = await router.routeWithResult(payload);
      delivered = outcome.delivered > 0;
    } else {
      await router.route(payload);
    }

    // Record dedupe window ONLY after at least one notification channel delivered
    if (delivered) {
      if (!alertDedupeUntilBySig.has(failureSignature)) {
        trimMapIfNeeded(alertDedupeUntilBySig);
      }
      alertDedupeUntilBySig.set(failureSignature, now + ALERT_DEDUPE_MS);
    }
  } catch (err) {
    logger.error(
      '[AI-SecOps] Failed to dispatch font threat notification',
      err instanceof Error ? err : new Error(String(err))
    );
  }
}

export function resetFontSecOpsStateForTesting(): void {
  malformedTimestampsByUser.clear();
  timeoutTimestampsByUser.clear();
  cooldownUntilByUser.clear();
  alertDedupeUntilBySig.clear();
}
