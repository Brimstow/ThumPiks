/**
 * Repeatable Phase 1 Planner Ensemble Benchmark (Control + 4 Drafter Variants)
 *
 * Usage (from thumpiks/):
 *   Remove-Item Env:OPENROUTER_API_KEY -ErrorAction SilentlyContinue
 *   npx ts-node --transpile-only scripts/eval-planner-ensemble.ts
 *
 * Options:
 *   --out <dir>     Output directory (default: thumpiks/scratch/planner-eval)
 *   --smoke-only    Run only 2 briefs (1 text + 1 vision) to sanity-check wiring
 */

import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import {
  planThumbnailBets,
  type PlanThumbnailBetsResult,
} from '../src/modules/thumbnail/thumbnail-planner.service';

interface EvalBrief {
  id: string;
  label: string;
  prompt: string;
  style: string;
  hasFaceRefs?: boolean;
  inspireFixture?: string;
}

interface EvalArm {
  id: string;
  label: string;
  ensembleEnabled: boolean;
  textPrimary: string;
  textSecondary?: string;
  visionPrimary: string;
  visionSecondary?: string;
}

interface HttpCallRecord {
  model: string;
  status: number;
  latencyMs: number;
  costUsd: number;
  promptTokens: number;
  completionTokens: number;
  finishReason: string | null;
  preContractScenePrompts: string[];
  hasReasoningParam: boolean;
}

interface BriefArmResult {
  armId: string;
  briefId: string;
  variants: number;
  hasVision: boolean;
  wallLatencyMs: number;
  plannerFallback: boolean;
  fallbackReason?: string;
  plannerModel: string;
  costUsd: number;
  httpCalls: HttpCallRecord[];
  wordCompliantCount: number;
  charCompliantCount: number;
  totalHeadlines: number;
  preContractDiversity: number | null;
  result: PlanThumbnailBetsResult;
}

const INSPIRE_DIR = path.join(__dirname, 'fixtures', 'inspire');
const DEFAULT_OUT_DIR = path.join(process.cwd(), 'scratch', 'planner-eval');
const CONCURRENCY = 2;

const STOPWORDS = new Set([
  'the',
  'and',
  'with',
  'for',
  'from',
  'into',
  'over',
  'that',
  'this',
  'your',
  'on',
  'in',
  'at',
  'of',
  'to',
  'a',
  'an',
  'no',
  'text',
]);

const ARMS: readonly EvalArm[] = [
  {
    id: 'Control',
    label: 'Control (gpt-4.1-mini text / qwen3.8-flash vision)',
    ensembleEnabled: false,
    textPrimary: 'openai/gpt-4.1-mini',
    visionPrimary: 'qwen/qwen3.8-flash',
  },
  {
    id: 'V1_Single_Haiku',
    label: 'V1 — Single Haiku (claude-haiku-5.5)',
    ensembleEnabled: false,
    textPrimary: 'anthropic/claude-haiku-5.5',
    visionPrimary: 'anthropic/claude-haiku-5.5',
  },
  {
    id: 'V2_Haiku_DeepSeek',
    label: 'V2 — Haiku + DeepSeek (claude-haiku-5.5 + deepseek-v4.1-flash-1214)',
    ensembleEnabled: true,
    textPrimary: 'anthropic/claude-haiku-5.5',
    textSecondary: 'deepseek/deepseek-v4.1-flash-1214',
    visionPrimary: 'anthropic/claude-haiku-5.5',
    visionSecondary: 'deepseek/deepseek-v4.1-flash-1214',
  },
  {
    id: 'V3_Haiku_Qwen',
    label: 'V3 — Haiku + Qwen (claude-haiku-5.5 + qwen3.8-flash)',
    ensembleEnabled: true,
    textPrimary: 'anthropic/claude-haiku-5.5',
    textSecondary: 'qwen/qwen3.8-flash',
    visionPrimary: 'anthropic/claude-haiku-5.5',
    visionSecondary: 'qwen/qwen3.8-flash',
  },
  {
    id: 'V4_NoClaude_DeepSeek_Qwen',
    label: 'V4 — No Claude (deepseek-v4.1-flash-1214 + qwen3.8-flash)',
    ensembleEnabled: true,
    textPrimary: 'deepseek/deepseek-v4.1-flash-1214',
    textSecondary: 'qwen/qwen3.8-flash',
    visionPrimary: 'deepseek/deepseek-v4.1-flash-1214',
    visionSecondary: 'qwen/qwen3.8-flash',
  },
];

const BRIEFS: readonly EvalBrief[] = [
  {
    id: 'T1_tech_cloud_bill',
    label: 'Tech — Cloud bill shock',
    prompt: 'I moved my SaaS off AWS to a $40 bare-metal box and saved $2,400/month',
    style: 'bold',
    hasFaceRefs: true,
  },
  {
    id: 'T2_ai_coding_bench',
    label: 'Coding — AI benchmark showdown',
    prompt: 'Testing 3 AI coding models on a real production bug — only one actually fixed it',
    style: 'vibrant',
    hasFaceRefs: true,
  },
  {
    id: 'T3_finance_mistake',
    label: 'Finance — Credit card trap',
    prompt: 'Why 80% of people lose money on cashback credit cards without noticing',
    style: 'dramatic',
    hasFaceRefs: true,
  },
  {
    id: 'T4_commentary_reset',
    label: 'Commentary — Creator economy shift',
    prompt: 'YouTube quietly changed recommendations again and small channels are suddenly winning',
    style: 'editorial',
    hasFaceRefs: true,
  },
  {
    id: 'T5_tutorial_minimal',
    label: 'Tutorial — Clean Notion/workflow setup',
    prompt: 'My calm 10-minute morning planning system on a bright white minimalist desk',
    style: 'minimalist',
  },
  {
    id: 'T6_gaming_challenge',
    label: 'Gaming — Hardcore survival challenge',
    prompt: 'Surviving 100 days in hardcore mode with zero armor and one wooden sword',
    style: 'gaming',
  },
  {
    id: 'T7_hardware_review',
    label: 'Hardware — M-series laptop battery',
    prompt: 'I unplugged my laptop for an entire 3-day flight and still had 22% left',
    style: 'cinematic',
    hasFaceRefs: true,
  },
  {
    id: 'T8_cooking_spectacle',
    label: 'Lifestyle — Street ramen showdown',
    prompt: '$3 convenience store ramen vs $90 chef ramen — blind taste test reaction',
    style: 'vibrant',
    hasFaceRefs: true,
  },
  {
    id: 'V1_inspire_dark_left',
    label: 'Vision — Dark left-third bold layout',
    prompt: 'Why most solo developers burn out right before launch day',
    style: 'bold',
    hasFaceRefs: true,
    inspireFixture: 'dark-left-bold.jpg',
  },
  {
    id: 'V2_inspire_light_right',
    label: 'Vision — Bright white editorial layout',
    prompt: 'How I rebuilt my entire design system in one calm weekend',
    style: 'minimalist',
    inspireFixture: 'light-right-editorial.jpg',
  },
  {
    id: 'V3_inspire_versus',
    label: 'Vision — Red vs blue versus split',
    prompt: 'Local LLMs vs Cloud APIs in 2027 — honest speed and cost test',
    style: 'vibrant',
    hasFaceRefs: true,
    inspireFixture: 'versus-split.jpg',
  },
  {
    id: 'V4_inspire_top_band',
    label: 'Vision — Top-band breaking news layout',
    prompt: 'Major outage just took down half the internet for 4 hours',
    style: 'dramatic',
    hasFaceRefs: true,
    inspireFixture: 'top-band-breaking.jpg',
  },
];

function tokenize(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter(w => w.length > 2 && !STOPWORDS.has(w))
  );
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter += 1;
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
}

function meanPairwiseDiversity(prompts: readonly string[]): number | null {
  if (prompts.length < 2) return null;
  const sets = prompts.map(tokenize);
  let sum = 0;
  let pairs = 0;
  for (let i = 0; i < sets.length; i += 1) {
    for (let j = i + 1; j < sets.length; j += 1) {
      sum += 1 - jaccardSimilarity(sets[i]!, sets[j]!);
      pairs += 1;
    }
  }
  return pairs > 0 ? sum / pairs : null;
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)
  );
  return sorted[idx]!;
}

function countWords(text: string): number {
  const trimmed = text.trim();
  return trimmed.length === 0 ? 0 : trimmed.split(/\s+/).length;
}

function loadEnvSafely(): string {
  const envPath = path.join(process.cwd(), '.env');
  const osKey = process.env.OPENROUTER_API_KEY?.trim() || '';
  let fileKey = '';
  if (fs.existsSync(envPath)) {
    const parsed = dotenv.parse(fs.readFileSync(envPath));
    fileKey = parsed.OPENROUTER_API_KEY?.trim() || '';
  }
  if (osKey && fileKey && osKey !== fileKey) {
    console.warn(
      'WARNING: OS OPENROUTER_API_KEY differs from .env (stale OS key may shadow .env). Unset it before running!'
    );
  }
  dotenv.config({ path: envPath });
  const finalKey = process.env.OPENROUTER_API_KEY?.trim() || '';
  if (!finalKey) {
    throw new Error('OPENROUTER_API_KEY not found in environment or .env');
  }
  return finalKey;
}

function loadFixtureDataUri(filename: string): string {
  const filePath = path.join(INSPIRE_DIR, filename);
  const buf = fs.readFileSync(filePath);
  return `data:image/jpeg;base64,${buf.toString('base64')}`;
}

function extractRawScenePrompts(payload: unknown): string[] {
  const raw = payload as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const content = raw?.choices?.[0]?.message?.content;
  if (typeof content !== 'string') return [];
  try {
    const cleaned = content
      .trim()
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/, '')
      .trim();
    const parsed = JSON.parse(cleaned) as {
      bets?: Array<{ scenePrompt?: unknown }>;
    };
    if (!Array.isArray(parsed?.bets)) return [];
    return parsed.bets
      .map(b => (typeof b?.scenePrompt === 'string' ? b.scenePrompt : ''))
      .filter(s => s.length > 0);
  } catch {
    return [];
  }
}

async function runSingleBriefArm(
  arm: EvalArm,
  brief: EvalBrief,
  variants: number,
  apiKey: string
): Promise<BriefArmResult> {
  const httpCalls: HttpCallRecord[] = [];
  const wrappedFetch: typeof fetch = async (input, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      model?: string;
      reasoning?: unknown;
    };
    const t0 = Date.now();
    const res = await globalThis.fetch(input, init);
    const latencyMs = Date.now() - t0;
    const text = await res.clone().text();

    let costUsd = 0;
    let promptTokens = 0;
    let completionTokens = 0;
    let finishReason: string | null = null;
    let preContractScenePrompts: string[] = [];

    if (res.ok) {
      try {
        const json = JSON.parse(text) as {
          usage?: {
            cost?: number;
            prompt_tokens?: number;
            completion_tokens?: number;
          };
          choices?: Array<{ finish_reason?: string | null }>;
        };
        if (typeof json?.usage?.cost === 'number') costUsd = json.usage.cost;
        if (typeof json?.usage?.prompt_tokens === 'number')
          promptTokens = json.usage.prompt_tokens;
        if (typeof json?.usage?.completion_tokens === 'number')
          completionTokens = json.usage.completion_tokens;
        finishReason = json?.choices?.[0]?.finish_reason ?? null;
        preContractScenePrompts = extractRawScenePrompts(json);
      } catch {
        // leave defaults
      }
    }

    httpCalls.push({
      model: body.model ?? 'unknown',
      status: res.status,
      latencyMs,
      costUsd,
      promptTokens,
      completionTokens,
      finishReason,
      preContractScenePrompts,
      hasReasoningParam: body.reasoning !== undefined,
    });
    return res;
  };

  const hasVision = Boolean(brief.inspireFixture);
  const inspireImageDataUri = brief.inspireFixture
    ? loadFixtureDataUri(brief.inspireFixture)
    : undefined;
  const primary = hasVision ? arm.visionPrimary : arm.textPrimary;
  const secondary = hasVision ? arm.visionSecondary : arm.textSecondary;

  const tStart = Date.now();
  const result = await planThumbnailBets({
    prompt: brief.prompt,
    style: brief.style,
    variants,
    hasFaceRefs: brief.hasFaceRefs,
    ...(inspireImageDataUri ? { inspireImageDataUri } : {}),
    primaryModelOverride: primary,
    ...(secondary ? { secondaryModelOverride: secondary } : {}),
    ensembleEnabled: arm.ensembleEnabled,
    orchestratorExecutorEnabled: false,
    softDeadlineMs: 6000,
    timeoutMs: 25_000,
    openRouterApiKey: apiKey,
    fetchImpl: wrappedFetch,
  });
  const wallLatencyMs = Date.now() - tStart;

  const nonEmptyHeadlines = result.bets
    .map(b => b.headline.trim())
    .filter(h => h.length > 0);
  const wordCompliantCount = nonEmptyHeadlines.filter(
    h => countWords(h) <= 4
  ).length;
  const charCompliantCount = nonEmptyHeadlines.filter(
    h => h.length <= 28
  ).length;

  const allPreContract = httpCalls.flatMap(c => c.preContractScenePrompts);
  const preContractDiversity = meanPairwiseDiversity(allPreContract);
  const costUsd = httpCalls.reduce((sum, c) => sum + c.costUsd, 0);

  return {
    armId: arm.id,
    briefId: brief.id,
    variants,
    hasVision,
    wallLatencyMs,
    plannerFallback: result.plannerFallback,
    ...(result.fallbackReason ? { fallbackReason: result.fallbackReason } : {}),
    plannerModel: result.plannerModel,
    costUsd,
    httpCalls,
    wordCompliantCount,
    charCompliantCount,
    totalHeadlines: nonEmptyHeadlines.length,
    preContractDiversity,
    result,
  };
}

async function runPool<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;
  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (cursor < items.length) {
        const idx = cursor;
        cursor += 1;
        results[idx] = await fn(items[idx]!);
      }
    }
  );
  await Promise.all(workers);
  return results;
}

function summarizeArm(arm: EvalArm, rows: BriefArmResult[]) {
  const latencies = rows.map(r => r.wallLatencyMs);
  const passCount = rows.filter(r => !r.plannerFallback).length;
  const totalCost = rows.reduce((s, r) => s + r.costUsd, 0);
  const wordOk = rows.reduce((s, r) => s + r.wordCompliantCount, 0);
  const charOk = rows.reduce((s, r) => s + r.charCompliantCount, 0);
  const totalH = rows.reduce((s, r) => s + r.totalHeadlines, 0);
  const divVals = rows
    .map(r => r.preContractDiversity)
    .filter((v): v is number => v !== null);
  const avgDiv =
    divVals.length > 0
      ? divVals.reduce((s, v) => s + v, 0) / divVals.length
      : 0;
  const httpRetries = rows.reduce(
    (s, r) =>
      s +
      r.httpCalls.filter(c => c.status === 400 || c.status === 404).length,
    0
  );
  const truncations = rows.reduce(
    (s, r) => s + r.httpCalls.filter(c => c.finishReason === 'length').length,
    0
  );

  return {
    armId: arm.id,
    label: arm.label,
    runs: rows.length,
    p50Ms: percentile(latencies, 50),
    p95Ms: percentile(latencies, 95),
    passRate: rows.length > 0 ? passCount / rows.length : 0,
    fallbackRate: rows.length > 0 ? 1 - passCount / rows.length : 0,
    totalCostUsd: totalCost,
    meanCostUsd: rows.length > 0 ? totalCost / rows.length : 0,
    wordCompliance: totalH > 0 ? wordOk / totalH : 0,
    charCompliance28: totalH > 0 ? charOk / totalH : 0,
    meanDiversity: avgDiv,
    http400_404Retries: httpRetries,
    lengthTruncations: truncations,
  };
}

function buildMarkdownReport(
  allRows: BriefArmResult[],
  smoke4Rows: BriefArmResult[]
): string {
  const lines: string[] = [
    '# Phase 1 Planner Ensemble Benchmark Report',
    '',
    `Generated: ${new Date().toISOString()}`,
    '',
    '## Summary (`variants: 3` — Main Eval)',
    '',
    '| Arm | Runs | p50 (ms) | p95 (ms) | Pass % | Fallback % | Mean Cost | Total Cost | <=4w % | <=28c % | Pre-Contract Diversity | 400/404 | Trunc |',
    '| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |',
  ];

  for (const arm of ARMS) {
    const rows = allRows.filter(r => r.armId === arm.id);
    const s = summarizeArm(arm, rows);
    lines.push(
      `| **${arm.id}** | ${s.runs} | ${s.p50Ms} | ${s.p95Ms} | ${(s.passRate * 100).toFixed(0)}% | ${(s.fallbackRate * 100).toFixed(0)}% | $${s.meanCostUsd.toFixed(5)} | $${s.totalCostUsd.toFixed(4)} | ${(s.wordCompliance * 100).toFixed(0)}% | ${(s.charCompliance28 * 100).toFixed(0)}% | ${s.meanDiversity.toFixed(3)} | ${s.http400_404Retries} | ${s.lengthTruncations} |`
    );
  }

  lines.push(
    '',
    '## Text vs. Vision Split (`variants: 3`)',
    '',
    '| Arm | Mode | p50 (ms) | p95 (ms) | Pass % | Mean Cost | Diversity |',
    '| :--- | :---: | :---: | :---: | :---: | :---: | :---: |'
  );
  for (const arm of ARMS) {
    for (const [mode, isVis] of [
      ['text', false],
      ['vision', true],
    ] as const) {
      const rows = allRows.filter(
        r => r.armId === arm.id && r.hasVision === isVis
      );
      if (rows.length === 0) continue;
      const s = summarizeArm(arm, rows);
      lines.push(
        `| ${arm.id} | ${mode} | ${s.p50Ms} | ${s.p95Ms} | ${(s.passRate * 100).toFixed(0)}% | $${s.meanCostUsd.toFixed(5)} | ${s.meanDiversity.toFixed(3)} |`
      );
    }
  }

  if (smoke4Rows.length > 0) {
    lines.push(
      '',
      '## `variants: 4` Truncation Smoke Check',
      '',
      '| Arm | Brief | Latency (ms) | Fallback | Reason | Truncations | Cost |',
      '| :--- | :--- | :---: | :---: | :--- | :---: | :---: |'
    );
    for (const r of smoke4Rows) {
      const truncs = r.httpCalls.filter(
        c => c.finishReason === 'length'
      ).length;
      lines.push(
        `| ${r.armId} | ${r.briefId} | ${r.wallLatencyMs} | ${r.plannerFallback} | ${r.fallbackReason ?? '—'} | ${truncs} | $${r.costUsd.toFixed(5)} |`
      );
    }
  }

  lines.push('', '## Side-by-Side Headlines & Archetypes (`variants: 3`)', '');
  const briefIds = Array.from(new Set(allRows.map(r => r.briefId)));
  for (const bid of briefIds) {
    const brief = BRIEFS.find(b => b.id === bid);
    lines.push(`### ${bid} — ${brief?.label ?? bid}`, `> "${brief?.prompt}"`, '');
    for (const arm of ARMS) {
      const row = allRows.find(r => r.armId === arm.id && r.briefId === bid);
      if (!row) continue;
      const betsSummary = row.result.bets
        .map(
          b =>
            `\`${b.archetype}/${b.textLane}\` **"${b.headline || '(no-text)'}"**`
        )
        .join(' · ');
      const status = row.plannerFallback
        ? `FALLBACK(${row.fallbackReason ?? 'unknown'})`
        : `${row.wallLatencyMs}ms $${row.costUsd.toFixed(4)}`;
      lines.push(`- **${arm.id}** (${status}, \`${row.plannerModel}\`): ${betsSummary}`);
    }
    lines.push('');
  }

  return lines.join('\n');
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf('--out');
  const outDir =
    outIdx >= 0 && args[outIdx + 1] ? args[outIdx + 1]! : DEFAULT_OUT_DIR;
  const smokeOnly = args.includes('--smoke-only');

  const apiKey = loadEnvSafely();
  const activeBriefs = smokeOnly
    ? [BRIEFS[0]!, BRIEFS[8]!]
    : BRIEFS;

  const jobs: Array<{ arm: EvalArm; brief: EvalBrief }> = [];
  for (const brief of activeBriefs) {
    for (const arm of ARMS) {
      jobs.push({ arm, brief });
    }
  }

  console.log(
    `Running ${jobs.length} planner evaluations (${activeBriefs.length} briefs x ${ARMS.length} arms, concurrency=${CONCURRENCY})...`
  );
  const mainRows = await runPool(jobs, CONCURRENCY, async job => {
    const res = await runSingleBriefArm(job.arm, job.brief, 3, apiKey);
    console.log(
      `  [v3] ${job.brief.id} | ${job.arm.id} -> ${res.wallLatencyMs}ms | fallback=${res.plannerFallback}${res.fallbackReason ? `(${res.fallbackReason})` : ''} | $${res.costUsd.toFixed(5)} | calls=${res.httpCalls.length}`
    );
    return res;
  });

  const smoke4Briefs = smokeOnly ? [] : [BRIEFS[0]!, BRIEFS[10]!];
  const smoke4Jobs: Array<{ arm: EvalArm; brief: EvalBrief }> = [];
  for (const brief of smoke4Briefs) {
    for (const arm of ARMS) {
      smoke4Jobs.push({ arm, brief });
    }
  }
  const smoke4Rows =
    smoke4Jobs.length > 0
      ? await runPool(smoke4Jobs, CONCURRENCY, async job => {
          const res = await runSingleBriefArm(job.arm, job.brief, 4, apiKey);
          console.log(
            `  [v4-smoke] ${job.brief.id} | ${job.arm.id} -> ${res.wallLatencyMs}ms | fallback=${res.plannerFallback}${res.fallbackReason ? `(${res.fallbackReason})` : ''} | $${res.costUsd.toFixed(5)}`
          );
          return res;
        })
      : [];

  fs.mkdirSync(outDir, { recursive: true });
  const md = buildMarkdownReport(mainRows, smoke4Rows);
  const mdPath = path.join(outDir, 'report.md');
  const jsonPath = path.join(outDir, 'report.json');
  fs.writeFileSync(mdPath, md, 'utf8');
  fs.writeFileSync(
    jsonPath,
    JSON.stringify({ mainRows, smoke4Rows }, null, 2),
    'utf8'
  );
  console.log(`\nSaved benchmark reports:\n  ${mdPath}\n  ${jsonPath}`);
}

main().catch(err => {
  console.error('Benchmark failed:', err);
  process.exit(1);
});
