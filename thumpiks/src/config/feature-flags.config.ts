/**
 * Backend Feature Flags Configuration (Wave 3C Staggered Rollout).
 *
 * All Wave 3C typography upsell features default to `false` (dark in prod)
 * until explicitly enabled via environment variables.
 */

export interface TypographyFeatureFlags {
  /** Wave 3C-1: Save & apply custom Typography DNA presets ("My Styles"). */
  savedStyles: boolean;
  /** Wave 3C-2: Built-in & custom texture-masked headline fills. */
  textureFills: boolean;
  /** Wave 3C-3: Sandboxed Ultra Pro custom .ttf/.otf font uploads. */
  customFonts: boolean;
}

export function getTypographyFeatureFlags(): TypographyFeatureFlags {
  return {
    savedStyles: process.env.FEATURE_TYPOGRAPHY_SAVED_STYLES === 'true',
    textureFills: process.env.FEATURE_TYPOGRAPHY_TEXTURE_FILLS === 'true',
    customFonts: process.env.FEATURE_TYPOGRAPHY_CUSTOM_FONTS === 'true',
  };
}

export interface PlannerFeatureFlags {
  /** Phase 1: 2-model parallel pre-render planner ensemble for variants >= 2. */
  ensemble: boolean;
  /** Soft deadline (ms) to abort slower Drafter B once Drafter A reaches full quorum. */
  ensembleSoftDeadlineMs: number;
  /** Pattern C: Orchestrator -> parallel per-bet Executor with cross-provider backups. */
  orchestratorExecutor: boolean;
  /** Per-attempt timeout (ms) for Pattern C Stage 1 Orchestrator models. */
  orchestratorTimeoutMs: number;
  /** Primary timeout (ms) for Pattern C Stage 2 per-bet Executor. */
  executorTimeoutMs: number;
  /** Backup timeout (ms) for Pattern C Stage 2 per-bet Executor failover. */
  executorBackupTimeoutMs: number;
}

export const DEFAULT_PLANNER_ENSEMBLE_SOFT_DEADLINE_MS = 6000;
export const DEFAULT_PLANNER_ORCHESTRATOR_TIMEOUT_MS = 10000;
export const DEFAULT_PLANNER_EXECUTOR_TIMEOUT_MS = 5500;
export const DEFAULT_PLANNER_EXECUTOR_BACKUP_TIMEOUT_MS = 5000;
export const MIN_PATTERN_C_STEP_TIMEOUT_MS = 1000;

function parsePositiveMs(
  raw: string | undefined,
  fallback: number,
  minMs = MIN_PATTERN_C_STEP_TIMEOUT_MS
): number {
  const num = Number(raw);
  return Number.isFinite(num) && num > 0
    ? Math.max(minMs, Math.floor(num))
    : fallback;
}

export function getPlannerFeatureFlags(): PlannerFeatureFlags {
  return {
    ensemble: process.env.FEATURE_PLANNER_ENSEMBLE === 'true',
    ensembleSoftDeadlineMs: parsePositiveMs(
      process.env.PLANNER_ENSEMBLE_SOFT_DEADLINE_MS,
      DEFAULT_PLANNER_ENSEMBLE_SOFT_DEADLINE_MS
    ),
    orchestratorExecutor:
      process.env.FEATURE_PLANNER_ORCHESTRATOR_EXECUTOR === 'true',
    orchestratorTimeoutMs: parsePositiveMs(
      process.env.PLANNER_ORCHESTRATOR_TIMEOUT_MS,
      DEFAULT_PLANNER_ORCHESTRATOR_TIMEOUT_MS
    ),
    executorTimeoutMs: parsePositiveMs(
      process.env.PLANNER_EXECUTOR_TIMEOUT_MS,
      DEFAULT_PLANNER_EXECUTOR_TIMEOUT_MS
    ),
    executorBackupTimeoutMs: parsePositiveMs(
      process.env.PLANNER_EXECUTOR_BACKUP_TIMEOUT_MS,
      DEFAULT_PLANNER_EXECUTOR_BACKUP_TIMEOUT_MS
    ),
  };
}
